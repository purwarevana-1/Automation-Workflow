import {
  ApprovalRequiredError,
  type LLMMessage,
  PermissionDeniedError,
  type TaskRecord,
  WorkforceError,
  createLogger,
  generateId,
} from '@ai-workforce/shared';
import type { ModelRouter } from '@ai-workforce/ai-provider';
import type { AgentRegistry } from '@ai-workforce/agent-registry';
import type { AuditStore } from '@ai-workforce/audit-log';
import type { MemoryService } from '@ai-workforce/memory-system';
import type { ToolRegistry } from '@ai-workforce/tool-registry';

export interface ExecutionOptions {
  traceId: string;
  maxSteps?: number;
  dependencyOutputs?: Array<{ key: string; title: string; outputSummary: string | null; artifacts: string[] }>;
  extraSystemPrompt?: string;
  preApprovedApprovalId?: string;
  responseJson?: boolean;
}

export interface ExecutionResult {
  runId: string;
  output: string;
  artifacts: string[];
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  stepsExecuted: number;
}

export class ExecutionEngine {
  private readonly logger = createLogger('execution-engine');

  constructor(
    private readonly agentRegistry: AgentRegistry,
    private readonly modelRouter: ModelRouter,
    private readonly toolRegistry: ToolRegistry,
    private readonly memoryService: MemoryService,
    private readonly auditStore: AuditStore,
    private readonly defaultMaxSteps = 10,
  ) {}

  async executeTask(task: TaskRecord, agentId: string, options: ExecutionOptions): Promise<ExecutionResult> {
    const registered = this.agentRegistry.get(agentId);
    const agent = registered.manifest;
    const runId = generateId('run');
    const maxSteps = options.maxSteps ?? this.defaultMaxSteps;
    const artifacts: string[] = [];

    this.agentRegistry.setStatus(agentId, 'EXECUTING', task.id);

    try {
      const memoryContext = await this.memoryService.readForAgent(agent, {
        query: `${task.title} ${task.description}`,
        directiveId: task.rootDirectiveId,
      });

      const systemPrompt = [
        `Role: ${agent.name} (${agent.role})`,
        `Objective: ${agent.objective}`,
        `Instructions: ${agent.instructions}`,
        `Output Contract: ${agent.outputContract}`,
        options.extraSystemPrompt ?? '',
      ]
        .filter(Boolean)
        .join('\n\n');

      const depText =
        options.dependencyOutputs && options.dependencyOutputs.length > 0
          ? options.dependencyOutputs
              .map(
                (d) =>
                  `- [${d.key}] ${d.title}: ${d.outputSummary ?? 'No summary'} (artifacts: ${d.artifacts.join(', ') || 'none'})`,
              )
              .join('\n')
          : 'None';

      const memText =
        memoryContext.episodic.length > 0 || memoryContext.semantic.length > 0
          ? [
              ...memoryContext.episodic.map((e) => `[Episodic:${e.agentId}] ${e.summary}`),
              ...memoryContext.semantic.map((s) => `[Knowledge:${s.title}] ${s.content}`),
            ].join('\n')
          : 'None';

      const userPrompt = [
        `Task ID: ${task.id}`,
        `Title: ${task.title}`,
        `Description: ${task.description}`,
        `Acceptance Criteria:\n${task.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`,
        task.reviewFeedback ? `Previous QA Feedback to Address:\n${task.reviewFeedback}` : '',
        `Upstream Dependency Outputs:\n${depText}`,
        `Relevant Memory Context:\n${memText}`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const messages: LLMMessage[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ];
      for (const m of messages) {
        this.memoryService.working.append(runId, m);
      }

      const tools = this.toolRegistry.getSpecsForAgent(agent);
      let totalInputTokens = 0;
      let totalOutputTokens = 0;
      let totalCostUsd = 0;
      let finalOutput = '';
      let stepsExecuted = 0;

      for (let step = 0; step < maxSteps; step++) {
        stepsExecuted += 1;
        const response = await this.modelRouter.complete(
          {
            modelProfile: agent.modelPolicy.primaryProfile,
            messages,
            tools: tools.length > 0 ? tools : undefined,
            responseJson: options.responseJson,
            temperature: agent.modelPolicy.temperature,
            maxTokens: agent.modelPolicy.maxTokensPerRun,
            traceId: options.traceId,
            directiveId: task.rootDirectiveId,
            taskId: task.id,
            agentId: agent.id,
          },
          {
            fallbackProfile: agent.modelPolicy.fallbackProfile,
            taskCostCapUsd: Math.min(task.maxCostUsd, agent.permissionScope.maxCostPerTaskUsd),
          },
        );

        totalInputTokens += response.usage.inputTokens;
        totalOutputTokens += response.usage.outputTokens;
        totalCostUsd += response.usage.estimatedCostUsd;

        await this.auditStore.record({
          traceId: options.traceId,
          directiveId: task.rootDirectiveId,
          taskId: task.id,
          agentId: agent.id,
          actorType: 'AI_AGENT',
          action: 'llm.completion',
          status: 'OK',
          details: { provider: response.provider, modelId: response.modelId, step: step + 1 },
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          costUsd: response.usage.estimatedCostUsd,
        });

        if (response.toolCalls.length === 0) {
          finalOutput = response.content;
          break;
        }

        messages.push({ role: 'assistant', content: response.content || '[Invoking tools]' });

        for (const call of response.toolCalls) {
          try {
            const toolResult = await this.toolRegistry.invoke(call.name, call.arguments, {
              agent,
              taskId: task.id,
              directiveId: task.rootDirectiveId,
              traceId: options.traceId,
              preApprovedApprovalId: options.preApprovedApprovalId,
              onArtifactWritten: (relPath) => {
                if (!artifacts.includes(relPath)) artifacts.push(relPath);
              },
            });
            const toolMsg: LLMMessage = {
              role: 'tool',
              toolCallId: call.id,
              toolName: call.name,
              content: toolResult,
            };
            messages.push(toolMsg);
            this.memoryService.working.append(runId, toolMsg);
          } catch (toolErr) {
            if (toolErr instanceof ApprovalRequiredError) {
              this.agentRegistry.setStatus(agentId, 'AWAITING_APPROVAL', task.id);
              throw toolErr;
            }
            if (toolErr instanceof PermissionDeniedError) {
              const denialMsg: LLMMessage = {
                role: 'tool',
                toolCallId: call.id,
                toolName: call.name,
                content: `PERMISSION_DENIED: ${toolErr.message}. Do not retry this restricted action.`,
              };
              messages.push(denialMsg);
              continue;
            }
            const errMsg: LLMMessage = {
              role: 'tool',
              toolCallId: call.id,
              toolName: call.name,
              content: `TOOL_ERROR: ${(toolErr as Error).message}`,
            };
            messages.push(errMsg);
          }
        }
      }

      if (!finalOutput) {
        finalOutput =
          messages.filter((m) => m.role === 'assistant').pop()?.content ??
          `Execution reached step limit (${maxSteps}) without explicit final message.`;
      }

      // Persist episodic summary if agent has a writable episodic namespace
      const epiNs = agent.memoryScope.writeNamespaces.find((ns) => ns.startsWith('episodic:'));
      if (epiNs) {
        await this.memoryService.writeEpisodic(agent, epiNs, {
          directiveId: task.rootDirectiveId,
          taskId: task.id,
          summary: `${task.title}: ${finalOutput.slice(0, 300)}`,
          outcome: 'COMPLETED',
        });
      }

      this.agentRegistry.setStatus(agentId, 'IDLE', null);
      this.memoryService.working.clear(runId);

      return {
        runId,
        output: finalOutput,
        artifacts,
        totalInputTokens,
        totalOutputTokens,
        totalCostUsd: Number(totalCostUsd.toFixed(6)),
        stepsExecuted,
      };
    } catch (error) {
      if (!(error instanceof ApprovalRequiredError)) {
        this.agentRegistry.recordExecutionError(agentId);
        this.agentRegistry.setStatus(agentId, 'IDLE', null);
        this.memoryService.working.clear(runId);
      }
      if (error instanceof WorkforceError) throw error;
      this.logger.error({ err: (error as Error).message, taskId: task.id, agentId }, 'Unhandled execution error');
      throw error;
    }
  }
}
