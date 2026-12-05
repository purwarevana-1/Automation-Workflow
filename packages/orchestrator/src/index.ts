import { EventEmitter } from 'node:events';
import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AppConfig,
  type ApprovalRequest,
  ApprovalRequiredError,
  type GlobalPolicy,
  GlobalPolicySchema,
  type TaskPlan,
  TaskPlanSchema,
  type TaskRecord,
  ValidationError,
  createLogger,
  generateId,
  loadConfig,
} from '@ai-workforce/shared';
import {
  type AuditStore,
  LangfuseTelemetryExporter,
  SqliteAuditStore,
  openSqliteDb,
} from '@ai-workforce/audit-log';
import {
  BudgetGuard,
  GeminiProvider,
  type LLMProvider,
  ModelRouter,
  MockProvider,
  OllamaProvider,
  type RoutingTable,
} from '@ai-workforce/ai-provider';
import { AgentRegistry } from '@ai-workforce/agent-registry';
import {
  type ApprovalStore,
  PermissionEvaluator,
  SqliteApprovalStore,
} from '@ai-workforce/permission-system';
import {
  DockerSandboxCommandRunner,
  LocalAllowlistedCommandRunner,
  ToolRegistry,
  registerBuiltInTools,
} from '@ai-workforce/tool-registry';
import { MemoryService, SqliteMemoryStore } from '@ai-workforce/memory-system';
import { DagScheduler, SqliteTaskStore, type TaskStore } from '@ai-workforce/task-manager';
import { ExecutionEngine } from '@ai-workforce/execution-engine';
import { ReviewEngine } from '@ai-workforce/review-system';

export interface DirectiveInput {
  title: string;
  description: string;
  acceptanceCriteria?: string[];
  maxCostUsd?: number;
  singleAgentId?: string;
}

export interface DirectiveResult {
  directiveId: string;
  traceId: string;
  rootTask: TaskRecord;
  subtasks: TaskRecord[];
  executiveReport: string | null;
  status: 'COMPLETED' | 'AWAITING_APPROVAL' | 'ESCALATED_TO_HUMAN' | 'FAILED';
}

export interface OrchestratorEngine {
  submitDirective(input: DirectiveInput): Promise<DirectiveResult>;
  resumeDirective(directiveId: string, approvalId?: string): Promise<DirectiveResult>;
}

export class DagOrchestrator extends EventEmitter implements OrchestratorEngine {
  private readonly logger = createLogger('orchestrator');
  private readonly scheduler = new DagScheduler();

  constructor(
    private readonly agentRegistry: AgentRegistry,
    private readonly taskStore: TaskStore,
    private readonly executionEngine: ExecutionEngine,
    private readonly reviewEngine: ReviewEngine,
    private readonly auditStore: AuditStore,
    private readonly managerAgentId = 'ai-manager',
    private readonly qaAgentId = 'ai-qa-engineer',
    private readonly secretaryAgentId = 'ai-secretary',
  ) {
    super();
  }

  async submitDirective(input: DirectiveInput): Promise<DirectiveResult> {
    const traceId = generateId('trc');
    const rootTask = await this.taskStore.create({
      title: input.title,
      description: input.description,
      acceptanceCriteria: input.acceptanceCriteria ?? ['Directive deliverables satisfy CEO requirements'],
      maxCostUsd: input.maxCostUsd ?? 1.0,
      status: 'CREATED',
    });

    await this.auditStore.record({
      traceId,
      directiveId: rootTask.id,
      taskId: rootTask.id,
      agentId: null,
      actorType: 'HUMAN_CEO',
      action: 'directive.submitted',
      status: 'OK',
      details: { title: input.title, singleAgentId: input.singleAgentId ?? null },
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    });
    this.emitEvent('directive:submitted', { directiveId: rootTask.id, title: input.title });

    // Phase 1 single-agent mode or multi-agent AI Manager decomposition
    if (input.singleAgentId) {
      const sub = await this.taskStore.create({
        parentTaskId: rootTask.id,
        rootDirectiveId: rootTask.id,
        key: 'single',
        title: input.title,
        description: input.description,
        acceptanceCriteria: input.acceptanceCriteria ?? ['Complete requested task within permission boundaries'],
        assignedAgentId: input.singleAgentId,
        status: 'QUEUED',
        maxCostUsd: input.maxCostUsd ?? 0.5,
      });
      await this.taskStore.update(rootTask.id, { status: 'IN_PROGRESS' });
      return this.runExecutionLoop(rootTask.id, traceId, undefined, false);
    }

    const plan = await this.planWithManager(rootTask, traceId);
    const ordered = this.scheduler.validateAcyclic(plan.subtasks);

    for (const st of ordered) {
      // Ensure assigned agent exists and is enabled
      const targetAgent = this.agentRegistry.get(st.assignedAgentId);
      if (!targetAgent.manifest.enabled || targetAgent.status === 'SUSPENDED') {
        throw new ValidationError(`Planned agent '${st.assignedAgentId}' is disabled or suspended`);
      }

      await this.taskStore.create({
        parentTaskId: rootTask.id,
        rootDirectiveId: rootTask.id,
        key: st.key,
        title: st.title,
        description: st.description,
        acceptanceCriteria: st.acceptanceCriteria,
        assignedAgentId: st.assignedAgentId,
        priority: st.priority,
        dependencies: st.dependencies,
        status: 'QUEUED',
        maxCostUsd: input.maxCostUsd ?? 0.5,
      });
    }

    await this.taskStore.update(rootTask.id, { status: 'TRIAGED' });
    this.emitEvent('directive:triaged', { directiveId: rootTask.id, subtaskCount: ordered.length });

    return this.runExecutionLoop(rootTask.id, traceId);
  }

  async resumeDirective(directiveId: string, approvalId?: string): Promise<DirectiveResult> {
    const traceId = generateId('trc');
    const tasks = await this.taskStore.listByDirective(directiveId);
    for (const t of tasks) {
      if (t.status === 'AWAITING_APPROVAL') {
        await this.taskStore.update(t.id, { status: 'QUEUED' });
      }
    }
    return this.runExecutionLoop(directiveId, traceId, approvalId);
  }

  private async runExecutionLoop(
    directiveId: string,
    traceId: string,
    preApprovedApprovalId?: string,
    runQaAndSecretary = true,
  ): Promise<DirectiveResult> {
    await this.taskStore.update(directiveId, { status: 'IN_PROGRESS' });

    while (true) {
      const allTasks = await this.taskStore.listByDirective(directiveId);
      const subtasks = allTasks.filter((t) => t.id !== directiveId);

      // Propagate blocked state if dependencies failed
      const blocked = this.scheduler.getNewlyBlockedTasks(subtasks);
      for (const b of blocked) {
        await this.taskStore.update(b.id, {
          status: 'BLOCKED',
          errorMessage: 'Upstream dependency failed or cancelled',
        });
      }

      const refreshed = (await this.taskStore.listByDirective(directiveId)).filter((t) => t.id !== directiveId);
      const ready = this.scheduler.getReadyTasks(refreshed);

      if (ready.length === 0) {
        break;
      }

      for (const task of ready) {
        const agentId = task.assignedAgentId;
        if (!agentId) {
          await this.taskStore.update(task.id, { status: 'FAILED', errorMessage: 'No assignedAgentId' });
          continue;
        }

        await this.taskStore.update(task.id, { status: 'IN_PROGRESS' });
        this.emitEvent('task:started', { directiveId, taskId: task.id, agentId });

        const depOutputs = refreshed
          .filter((t) => task.dependencies.includes(t.key))
          .map((t) => ({
            key: t.key,
            title: t.title,
            outputSummary: t.outputSummary,
            artifacts: t.artifacts,
          }));

        try {
          const execRes = await this.executionEngine.executeTask(task, agentId, {
            traceId,
            dependencyOutputs: depOutputs,
            preApprovedApprovalId,
          });

          if (!runQaAndSecretary) {
            await this.taskStore.update(task.id, {
              status: 'COMPLETED',
              outputSummary: execRes.output,
              artifacts: execRes.artifacts,
            });
            this.emitEvent('task:completed', { directiveId, taskId: task.id });
            continue;
          }

          await this.taskStore.update(task.id, {
            status: 'IN_REVIEW',
            outputSummary: execRes.output,
            artifacts: execRes.artifacts,
          });
          this.emitEvent('task:in_review', { directiveId, taskId: task.id });

          const review = await this.reviewEngine.reviewTask(task, execRes.output, execRes.artifacts, traceId);

          if (review.nextStatus === 'COMPLETED') {
            await this.taskStore.update(task.id, {
              status: 'COMPLETED',
              reviewFeedback: review.verdict.summary,
            });
            this.emitEvent('task:completed', { directiveId, taskId: task.id, score: review.verdict.score });
          } else if (review.nextStatus === 'CHANGES_REQUESTED') {
            await this.taskStore.update(task.id, {
              status: 'CHANGES_REQUESTED',
              reviewCycleCount: task.reviewCycleCount + 1,
              reviewFeedback: [review.verdict.summary, ...review.verdict.findings].join('\n- '),
            });
            this.emitEvent('task:changes_requested', { directiveId, taskId: task.id });
          } else {
            await this.taskStore.update(task.id, {
              status: 'ESCALATED_TO_HUMAN',
              reviewCycleCount: task.reviewCycleCount + 1,
              reviewFeedback: [review.verdict.summary, ...review.verdict.findings].join('\n- '),
            });
            this.emitEvent('task:escalated', { directiveId, taskId: task.id });
          }
        } catch (error) {
          if (error instanceof ApprovalRequiredError) {
            await this.taskStore.update(task.id, { status: 'AWAITING_APPROVAL' });
            await this.taskStore.update(directiveId, { status: 'AWAITING_APPROVAL' });
            this.emitEvent('approval:required', {
              directiveId,
              taskId: task.id,
              approvalId: error.approvalId,
            });
            const currentSubs = (await this.taskStore.listByDirective(directiveId)).filter((t) => t.id !== directiveId);
            return {
              directiveId,
              traceId,
              rootTask: await this.taskStore.get(directiveId),
              subtasks: currentSubs,
              executiveReport: null,
              status: 'AWAITING_APPROVAL',
            };
          }

          await this.taskStore.update(task.id, {
            status: 'FAILED',
            errorMessage: (error as Error).message,
          });
          this.logger.error({ taskId: task.id, err: (error as Error).message }, 'Subtask failed');
          this.emitEvent('task:failed', { directiveId, taskId: task.id, error: (error as Error).message });
        }
      }
    }

    const finalSubtasks = (await this.taskStore.listByDirective(directiveId)).filter((t) => t.id !== directiveId);
    const hasEscalated = finalSubtasks.some((t) => t.status === 'ESCALATED_TO_HUMAN');
    const hasFailed = finalSubtasks.some((t) => t.status === 'FAILED' || t.status === 'BLOCKED');

    const finalStatus: DirectiveResult['status'] = hasEscalated
      ? 'ESCALATED_TO_HUMAN'
      : hasFailed
        ? 'FAILED'
        : 'COMPLETED';

    let executiveReport: string | null = null;
    if (runQaAndSecretary && this.isAgentActive(this.secretaryAgentId)) {
      executiveReport = await this.generateSecretaryReport(directiveId, finalSubtasks, traceId);
    }

    const updatedRoot = await this.taskStore.update(directiveId, {
      status: finalStatus,
      outputSummary: executiveReport ?? finalSubtasks.map((s) => `[${s.key}] ${s.outputSummary ?? ''}`).join('\n'),
    });

    this.emitEvent('directive:finished', { directiveId, status: finalStatus });

    return {
      directiveId,
      traceId,
      rootTask: updatedRoot,
      subtasks: finalSubtasks,
      executiveReport,
      status: finalStatus,
    };
  }

  private isAgentActive(agentId: string): boolean {
    try {
      const a = this.agentRegistry.get(agentId);
      return a.manifest.enabled && a.status !== 'SUSPENDED' && a.status !== 'RETIRED';
    } catch {
      return false;
    }
  }

  private async planWithManager(rootTask: TaskRecord, traceId: string): Promise<TaskPlan> {
    const capabilities = this.agentRegistry.listCapabilities();
    const planningPrompt = [
      `Available Active Agents:\n${JSON.stringify(capabilities, null, 2)}`,
      `Return ONLY valid JSON matching { "summary": string, "subtasks": [{ "key": string, "title": string, "description": string, "assignedAgentId": string, "dependencies": string[], "acceptanceCriteria": string[], "priority": "low"|"medium"|"high"|"critical" }] }.`,
      `Do NOT assign tasks to '${this.managerAgentId}' or '${this.qaAgentId}'.`,
    ].join('\n\n');

    const result = await this.executionEngine.executeTask(rootTask, this.managerAgentId, {
      traceId,
      extraSystemPrompt: planningPrompt,
      responseJson: true,
    });

    const cleaned = result.output
      .trim()
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(cleaned);
    } catch (err) {
      throw new ValidationError(`AI Manager returned invalid JSON plan: ${(err as Error).message}`, {
        raw: result.output.slice(0, 400),
      });
    }

    const parsed = TaskPlanSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new ValidationError('AI Manager plan failed schema validation', {
        issues: parsed.error.issues,
      });
    }
    return parsed.data;
  }

  private async generateSecretaryReport(
    directiveId: string,
    subtasks: TaskRecord[],
    traceId: string,
  ): Promise<string> {
    const digest = await this.auditStore.getDigest(directiveId);
    const root = await this.taskStore.get(directiveId);
    const reportTask: TaskRecord = {
      ...root,
      title: `Executive Report: ${root.title}`,
      description: [
        `Prepare a concise factual executive summary for Human CEO.`,
        `Subtasks:\n${subtasks.map((s) => `- ${s.title} [${s.status}] (${s.assignedAgentId}): ${s.outputSummary ?? s.errorMessage ?? 'N/A'}`).join('\n')}`,
        `Audit Digest:\n${JSON.stringify(digest, null, 2)}`,
      ].join('\n\n'),
      assignedAgentId: this.secretaryAgentId,
    };
    const res = await this.executionEngine.executeTask(reportTask, this.secretaryAgentId, { traceId });
    return res.output;
  }

  private emitEvent(type: string, payload: Record<string, unknown>): void {
    this.emit('workforce-event', {
      type,
      timestamp: new Date().toISOString(),
      payload,
    });
  }
}

export class WebhookDispatcher {
  private readonly seenKeys = new Map<string, string>();

  constructor(
    private readonly secret: string,
    private readonly orchestrator: OrchestratorEngine,
    private readonly auditStore: AuditStore,
  ) {}

  verifySignature(rawBody: string, signatureHeader: string | undefined): boolean {
    if (!signatureHeader || !this.secret) return false;
    const provided = signatureHeader.replace(/^sha256=/i, '').trim();
    const expected = createHmac('sha256', this.secret).update(rawBody).digest('hex');
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  async handleTrigger(input: {
    idempotencyKey?: string;
    title: string;
    description: string;
    source: string;
    maxCostUsd?: number;
  }): Promise<{ deduplicated: boolean; directiveId: string; result?: DirectiveResult }> {
    if (input.idempotencyKey && this.seenKeys.has(input.idempotencyKey)) {
      return {
        deduplicated: true,
        directiveId: this.seenKeys.get(input.idempotencyKey)!,
      };
    }

    const result = await this.orchestrator.submitDirective({
      title: `[${input.source}] ${input.title}`,
      description: input.description,
      maxCostUsd: input.maxCostUsd,
    });

    if (input.idempotencyKey) {
      this.seenKeys.set(input.idempotencyKey, result.directiveId);
    }

    await this.auditStore.record({
      traceId: result.traceId,
      directiveId: result.directiveId,
      taskId: result.directiveId,
      agentId: null,
      actorType: 'SYSTEM',
      action: 'webhook.triggered',
      status: 'OK',
      details: { source: input.source, idempotencyKey: input.idempotencyKey ?? null },
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    });

    return {
      deduplicated: false,
      directiveId: result.directiveId,
      result,
    };
  }
}

export class SchedulerService {
  private readonly timers: NodeJS.Timeout[] = [];

  scheduleInterval(name: string, intervalMs: number, handler: () => Promise<void>): void {
    const timer = setInterval(() => {
      void handler().catch(() => {
        // Handled by caller/audit log
      });
    }, intervalMs);
    timer.unref();
    this.timers.push(timer);
    void name;
  }

  stopAll(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers.length = 0;
  }
}

export interface WorkforceRuntime {
  config: AppConfig;
  globalPolicy: GlobalPolicy;
  auditStore: AuditStore;
  approvalStore: ApprovalStore;
  agentRegistry: AgentRegistry;
  permissionEvaluator: PermissionEvaluator;
  toolRegistry: ToolRegistry;
  memoryService: MemoryService;
  taskStore: TaskStore;
  mockProvider: MockProvider;
  modelRouter: ModelRouter;
  executionEngine: ExecutionEngine;
  reviewEngine: ReviewEngine;
  orchestrator: DagOrchestrator;
  webhookDispatcher: WebhookDispatcher;
  scheduler: SchedulerService;
  shutdown: () => Promise<void>;
}

export function createWorkforceRuntime(options: {
  rootDir?: string;
  sqlitePath?: string;
  defaultProvider?: 'ollama' | 'gemini' | 'mock';
  cliApprovalCallback?: (req: ApprovalRequest) => Promise<boolean>;
} = {}): WorkforceRuntime {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.rootDir ? { WORKFORCE_ROOT: options.rootDir } : {}),
    ...(options.sqlitePath ? { SQLITE_PATH: options.sqlitePath } : {}),
    ...(options.defaultProvider ? { AI_DEFAULT_PROVIDER: options.defaultProvider } : {}),
  };

  const config = loadConfig(env);
  const root = config.resolvedRoot;

  const policyPath = path.join(root, 'config', 'policies', 'default.json');
  const routingPath = path.join(root, 'config', 'models', 'routing.json');
  const agentsDir = path.join(root, 'config', 'agents');

  const globalPolicy = GlobalPolicySchema.parse(JSON.parse(fs.readFileSync(policyPath, 'utf8')));
  const routingTable = JSON.parse(fs.readFileSync(routingPath, 'utf8')) as RoutingTable;
  routingTable.defaultProvider = config.AI_DEFAULT_PROVIDER;

  const sqliteDb = openSqliteDb(config.resolvedSqlitePath);
  const auditStore = new SqliteAuditStore(sqliteDb);
  const approvalStore = new SqliteApprovalStore(sqliteDb);
  const taskStore = new SqliteTaskStore(sqliteDb);
  const memoryPersistent = new SqliteMemoryStore(sqliteDb);

  const mockProvider = new MockProvider();
  const ollamaProvider = new OllamaProvider(config.OLLAMA_BASE_URL, config.OLLAMA_EMBEDDING_MODEL);
  const geminiProvider = new GeminiProvider(config.GEMINI_API_KEY);
  const providers: Partial<Record<'ollama' | 'gemini' | 'mock', LLMProvider>> = {
    mock: mockProvider,
    ollama: ollamaProvider,
    gemini: geminiProvider,
  };

  const telemetry = new LangfuseTelemetryExporter({
    enabled: config.LANGFUSE_ENABLED,
    baseUrl: config.LANGFUSE_BASE_URL,
    publicKey: config.LANGFUSE_PUBLIC_KEY,
    secretKey: config.LANGFUSE_SECRET_KEY,
  });

  const budgetGuard = new BudgetGuard(config.DAILY_COST_CAP_USD, auditStore);
  const modelRouter = new ModelRouter(providers, routingTable, env, budgetGuard, telemetry);

  const permissionEvaluator = new PermissionEvaluator(
    root,
    globalPolicy,
    approvalStore,
    auditStore,
    options.cliApprovalCallback,
  );

  const agentRegistry = new AgentRegistry();
  const embedder = config.AI_DEFAULT_PROVIDER === 'ollama' ? ollamaProvider : mockProvider;
  const memoryService = new MemoryService(memoryPersistent, embedder);

  const toolRegistry = new ToolRegistry(permissionEvaluator, auditStore, globalPolicy.limits.maxToolOutputChars);
  const commandRunner = config.ENABLE_DOCKER_SANDBOX
    ? new DockerSandboxCommandRunner()
    : new LocalAllowlistedCommandRunner();

  registerBuiltInTools(toolRegistry, {
    workspaceRoot: root,
    permissionEvaluator,
    agentRegistry,
    taskStore,
    memoryService,
    auditStore,
    commandRunner,
  });

  if (fs.existsSync(agentsDir)) {
    agentRegistry.loadFromDirectory(agentsDir);
  }

  const executionEngine = new ExecutionEngine(
    agentRegistry,
    modelRouter,
    toolRegistry,
    memoryService,
    auditStore,
    globalPolicy.limits.maxExecutionSteps,
  );

  const reviewEngine = new ReviewEngine(
    executionEngine,
    auditStore,
    'ai-qa-engineer',
    globalPolicy.limits.maxReviewCycles,
  );

  const orchestrator = new DagOrchestrator(
    agentRegistry,
    taskStore,
    executionEngine,
    reviewEngine,
    auditStore,
  );

  const webhookDispatcher = new WebhookDispatcher(config.HMAC_WEBHOOK_SECRET, orchestrator, auditStore);
  const scheduler = new SchedulerService();

  return {
    config,
    globalPolicy,
    auditStore,
    approvalStore,
    agentRegistry,
    permissionEvaluator,
    toolRegistry,
    memoryService,
    taskStore,
    mockProvider,
    modelRouter,
    executionEngine,
    reviewEngine,
    orchestrator,
    webhookDispatcher,
    scheduler,
    shutdown: async () => {
      scheduler.stopAll();
      sqliteDb.close();
    },
  };
}
