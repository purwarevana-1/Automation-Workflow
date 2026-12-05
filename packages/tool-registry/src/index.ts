import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  type AgentManifest,
  type LLMToolSpec,
  NotFoundError,
  type RiskLevel,
  ToolExecutionError,
  ValidationError,
  truncateText,
} from '@ai-workforce/shared';
import type { PermissionEvaluator } from '@ai-workforce/permission-system';
import type { AuditStore } from '@ai-workforce/audit-log';
import type { AgentRegistry } from '@ai-workforce/agent-registry';
import type { MemoryService } from '@ai-workforce/memory-system';
import type { TaskStore } from '@ai-workforce/task-manager';

const execFileAsync = promisify(execFile);

export interface ToolRuntimeContext {
  agent: AgentManifest;
  taskId: string;
  directiveId?: string;
  traceId: string;
  preApprovedApprovalId?: string;
  onArtifactWritten?: (relPath: string) => void;
}

export interface RegisteredTool<TInput = Record<string, unknown>> {
  name: string;
  description: string;
  riskLevel: RiskLevel;
  inputSchema: z.ZodType<TInput>;
  jsonSchema: Record<string, unknown>;
  execute: (args: TInput, ctx: ToolRuntimeContext) => Promise<unknown>;
}

export interface CommandRunner {
  run(command: string, cwd: string, timeoutMs?: number): Promise<{ stdout: string; stderr: string }>;
}

export class LocalAllowlistedCommandRunner implements CommandRunner {
  async run(command: string, cwd: string, timeoutMs = 30000): Promise<{ stdout: string; stderr: string }> {
    const parts = command.split(/\s+/).filter(Boolean);
    const bin = parts[0];
    if (!bin) throw new ToolExecutionError('shell.run_allowlisted', 'Empty command');
    const args = parts.slice(1);
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd,
      timeout: timeoutMs,
      shell: false,
      windowsHide: true,
    });
    return { stdout, stderr };
  }
}

export class DockerSandboxCommandRunner implements CommandRunner {
  constructor(private readonly image = 'ai-workforce-sandbox:latest') {}

  async run(command: string, cwd: string, timeoutMs = 45000): Promise<{ stdout: string; stderr: string }> {
    const parts = command.split(/\s+/).filter(Boolean);
    const { stdout, stderr } = await execFileAsync(
      'docker',
      [
        'run',
        '--rm',
        '--network=none',
        '--cpus=1',
        '--memory=512m',
        '--pids-limit=64',
        '-v',
        `${path.resolve(cwd)}:/workspace:rw`,
        '-w',
        '/workspace',
        this.image,
        ...parts,
      ],
      { timeout: timeoutMs, shell: false, windowsHide: true },
    );
    return { stdout, stderr };
  }
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool<Record<string, unknown>>>();

  constructor(
    private readonly permissionEvaluator: PermissionEvaluator,
    private readonly auditStore?: AuditStore,
    private readonly maxOutputChars = 16000,
  ) {}

  register<TInput extends Record<string, unknown>>(tool: RegisteredTool<TInput>): void {
    this.tools.set(tool.name, tool as unknown as RegisteredTool<Record<string, unknown>>);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  getToolNames(): Set<string> {
    return new Set(this.tools.keys());
  }

  getSpecsForAgent(agent: AgentManifest): LLMToolSpec[] {
    return agent.allowedTools
      .map((name) => this.tools.get(name))
      .filter((t): t is RegisteredTool<Record<string, unknown>> => Boolean(t))
      .map((t) => ({
        name: t.name,
        description: t.description,
        jsonSchema: t.jsonSchema,
      }));
  }

  async invoke(name: string, rawArgs: Record<string, unknown>, ctx: ToolRuntimeContext): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new NotFoundError('Tool', name);
    }

    const parsed = tool.inputSchema.safeParse(rawArgs);
    if (!parsed.success) {
      throw new ValidationError(`Invalid arguments for tool '${name}'`, {
        issues: parsed.error.issues,
      });
    }

    await this.permissionEvaluator.authorize({
      agent: ctx.agent,
      toolName: name,
      riskLevel: tool.riskLevel,
      args: parsed.data,
      taskId: ctx.taskId,
      directiveId: ctx.directiveId,
      traceId: ctx.traceId,
      preApprovedApprovalId: ctx.preApprovedApprovalId,
    });

    try {
      const result = await tool.execute(parsed.data, ctx);
      const serialized = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      const bounded = truncateText(serialized, this.maxOutputChars);

      await this.auditStore?.record({
        traceId: ctx.traceId,
        directiveId: ctx.directiveId ?? null,
        taskId: ctx.taskId,
        agentId: ctx.agent.id,
        actorType: 'AI_AGENT',
        action: `tool.exec:${name}`,
        status: 'OK',
        details: { args: parsed.data, outputChars: bounded.length },
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      });

      return bounded;
    } catch (error) {
      await this.auditStore?.record({
        traceId: ctx.traceId,
        directiveId: ctx.directiveId ?? null,
        taskId: ctx.taskId,
        agentId: ctx.agent.id,
        actorType: 'AI_AGENT',
        action: `tool.error:${name}`,
        status: 'ERROR',
        details: { args: parsed.data, error: (error as Error).message },
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      });
      if (error instanceof ToolExecutionError) throw error;
      throw new ToolExecutionError(name, (error as Error).message);
    }
  }
}

export interface BuiltInToolsDeps {
  workspaceRoot: string;
  permissionEvaluator: PermissionEvaluator;
  agentRegistry: AgentRegistry;
  taskStore: TaskStore;
  memoryService: MemoryService;
  auditStore: AuditStore;
  commandRunner?: CommandRunner;
}

export function registerBuiltInTools(registry: ToolRegistry, deps: BuiltInToolsDeps): void {
  const runner = deps.commandRunner ?? new LocalAllowlistedCommandRunner();

  registry.register({
    name: 'fs.read',
    description: 'Read a UTF-8 text file within allowed workspace paths',
    riskLevel: 'LOW',
    inputSchema: z.object({ path: z.string().min(1) }),
    jsonSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Relative workspace file path' } },
      required: ['path'],
    },
    execute: async (args, ctx) => {
      const abs = deps.permissionEvaluator.validatePathScope(args.path ?? '.', ctx.agent.permissionScope.fsReadPaths, 'read');
      return fs.readFileSync(abs, 'utf8');
    },
  });

  registry.register({
    name: 'fs.list',
    description: 'List files and directories inside an allowed workspace path',
    riskLevel: 'LOW',
    inputSchema: z.object({ path: z.string().default('.') }),
    jsonSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Relative directory path' } },
    },
    execute: async (args, ctx) => {
      const abs = deps.permissionEvaluator.validatePathScope(args.path ?? '.', ctx.agent.permissionScope.fsReadPaths, 'read');
      if (!fs.existsSync(abs)) return [];
      return fs.readdirSync(abs, { withFileTypes: true }).map((e) => ({
        name: e.name,
        type: e.isDirectory() ? 'dir' : 'file',
      }));
    },
  });

  registry.register({
    name: 'fs.write',
    description: 'Write UTF-8 content to an allowed workspace file path',
    riskLevel: 'MEDIUM',
    inputSchema: z.object({ path: z.string().min(1), content: z.string() }),
    jsonSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
    execute: async (args, ctx) => {
      const abs = deps.permissionEvaluator.validatePathScope(args.path, ctx.agent.permissionScope.fsWritePaths, 'write');
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, args.content, 'utf8');
      const rel = path.relative(deps.workspaceRoot, abs).split(path.sep).join('/');
      ctx.onArtifactWritten?.(rel);
      return { written: rel, bytes: Buffer.byteLength(args.content, 'utf8') };
    },
  });

  registry.register({
    name: 'shell.run_allowlisted',
    description: 'Run an allowlisted verification command (e.g., pnpm test, pnpm typecheck)',
    riskLevel: 'HIGH',
    inputSchema: z.object({ command: z.string().min(1) }),
    jsonSchema: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
    execute: async (args) => {
      return runner.run(args.command.trim(), deps.workspaceRoot);
    },
  });

  registry.register({
    name: 'git.status',
    description: 'Inspect git working tree status (read-only)',
    riskLevel: 'LOW',
    inputSchema: z.object({}),
    jsonSchema: { type: 'object', properties: {} },
    execute: async () => {
      return runner.run('git status', deps.workspaceRoot);
    },
  });

  registry.register({
    name: 'git.diff',
    description: 'Inspect git diff (read-only)',
    riskLevel: 'LOW',
    inputSchema: z.object({}),
    jsonSchema: { type: 'object', properties: {} },
    execute: async () => {
      return runner.run('git diff', deps.workspaceRoot);
    },
  });

  registry.register({
    name: 'web.search',
    description: 'Search technical references (returns structured placeholder if offline)',
    riskLevel: 'LOW',
    inputSchema: z.object({ query: z.string().min(1) }),
    jsonSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
    execute: async (args) => {
      return {
        query: args.query,
        note: 'Configure external search provider key or allowlisted web.fetch_allowlisted for live web results.',
      };
    },
  });

  registry.register({
    name: 'web.fetch_allowlisted',
    description: 'Fetch text content from an allowlisted HTTPS domain',
    riskLevel: 'MEDIUM',
    inputSchema: z.object({ url: z.string().url() }),
    jsonSchema: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
    execute: async (args) => {
      const response = await fetch(args.url, { method: 'GET' });
      const text = await response.text();
      return { status: response.status, body: truncateText(text, 8000) };
    },
  });

  registry.register({
    name: 'agent.list_capabilities',
    description: 'List active agents in AgentRegistry and their capabilities',
    riskLevel: 'LOW',
    inputSchema: z.object({}),
    jsonSchema: { type: 'object', properties: {} },
    execute: async () => deps.agentRegistry.listCapabilities(),
  });

  registry.register({
    name: 'task.get_status',
    description: 'Get current subtasks and status for a directive',
    riskLevel: 'LOW',
    inputSchema: z.object({ directiveId: z.string().min(1) }),
    jsonSchema: {
      type: 'object',
      properties: { directiveId: { type: 'string' } },
      required: ['directiveId'],
    },
    execute: async (args) => deps.taskStore.listByDirective(args.directiveId),
  });

  registry.register({
    name: 'task.get_summary',
    description: 'Get task list and outcome summaries for reporting',
    riskLevel: 'LOW',
    inputSchema: z.object({ directiveId: z.string().optional() }),
    jsonSchema: {
      type: 'object',
      properties: { directiveId: { type: 'string' } },
    },
    execute: async (args) =>
      args.directiveId ? deps.taskStore.listByDirective(args.directiveId) : deps.taskStore.listAll(50),
  });

  registry.register({
    name: 'memory.read',
    description: 'Query episodic and semantic memory within agent readNamespaces',
    riskLevel: 'LOW',
    inputSchema: z.object({ query: z.string().optional(), directiveId: z.string().optional() }),
    jsonSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, directiveId: { type: 'string' } },
    },
    execute: async (args, ctx) =>
      deps.memoryService.readForAgent(ctx.agent, { query: args.query, directiveId: args.directiveId }),
  });

  registry.register({
    name: 'memory.write',
    description: 'Persist a verified semantic knowledge entry within agent writeNamespaces',
    riskLevel: 'MEDIUM',
    inputSchema: z.object({
      namespace: z.string().min(1),
      title: z.string().min(1),
      content: z.string().min(1),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        namespace: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['namespace', 'title', 'content'],
    },
    execute: async (args, ctx) =>
      deps.memoryService.writeSemantic(ctx.agent, args.namespace, {
        title: args.title,
        content: args.content,
        sourceTaskId: ctx.taskId,
        verified: true,
      }),
  });

  registry.register({
    name: 'audit.get_digest',
    description: 'Read aggregated audit log statistics and token/cost totals',
    riskLevel: 'LOW',
    inputSchema: z.object({ directiveId: z.string().optional() }),
    jsonSchema: {
      type: 'object',
      properties: { directiveId: { type: 'string' } },
    },
    execute: async (args) => deps.auditStore.getDigest(args.directiveId),
  });

  registry.register({
    name: 'review.submit_verdict',
    description: 'Submit formal QA verdict (PASS or CHANGES_REQUESTED)',
    riskLevel: 'LOW',
    inputSchema: z.object({
      verdict: z.enum(['PASS', 'CHANGES_REQUESTED']),
      score: z.number().min(0).max(100),
      findings: z.array(z.string()).default([]),
      summary: z.string().min(1),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['PASS', 'CHANGES_REQUESTED'] },
        score: { type: 'number' },
        findings: { type: 'array', items: { type: 'string' } },
        summary: { type: 'string' },
      },
      required: ['verdict', 'score', 'summary'],
    },
    execute: async (args) => args,
  });

  registry.register({
    name: 'human.request_decision',
    description: 'Escalate a strategic decision to Human Orchestrator (CEO)',
    riskLevel: 'HIGH',
    inputSchema: z.object({ question: z.string().min(1), options: z.array(z.string()).default([]) }),
    jsonSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
      },
      required: ['question'],
    },
    execute: async (args) => ({ escalated: true, ...args }),
  });
}
