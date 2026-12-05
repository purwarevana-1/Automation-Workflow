import { describe, expect, it } from 'vitest';
import {
  type AgentManifest,
  ApprovalRequiredError,
  type GlobalPolicy,
  PermissionDeniedError,
} from '@ai-workforce/shared';
import { PermissionEvaluator, SqliteApprovalStore } from '@ai-workforce/permission-system';

const policy: GlobalPolicy = {
  version: '1.0.0',
  blockedPathPatterns: ['.env', '.env.*', 'config/policies/**'],
  blockedNetworkHosts: ['localhost', '127.0.0.1', '169.254.169.254'],
  allowlistedShellCommands: ['pnpm test', 'pnpm typecheck'],
  limits: {
    maxExecutionSteps: 10,
    maxReviewCycles: 3,
    maxToolOutputChars: 8000,
    defaultTaskTimeoutMs: 30000,
    dailyCostCapUsd: 5,
  },
};

const devAgent: AgentManifest = {
  id: 'ai-developer',
  name: 'AI Developer',
  role: 'ai-developer',
  version: '1.0.0',
  enabled: true,
  objective: 'Build features',
  instructions: 'Write clean code',
  outputContract: 'Summary',
  modelPolicy: { primaryProfile: 'local-coder', temperature: 0.1, maxTokensPerRun: 4096 },
  allowedTools: ['fs.read', 'fs.write', 'shell.run_allowlisted', 'web.fetch_allowlisted'],
  permissionScope: {
    fsReadPaths: ['packages/**', 'docs/**'],
    fsWritePaths: ['packages/**', 'artifacts/code/**'],
    allowedCommands: ['pnpm test'],
    networkDomains: ['nodejs.org'],
    maxCostPerTaskUsd: 0.5,
    requiresHumanApprovalFor: ['shell.run_allowlisted'],
  },
  memoryScope: { readNamespaces: ['episodic:engineering'], writeNamespaces: ['episodic:engineering'] },
  escalationPolicy: { maxRetries: 2, maxReviewCycles: 3, escalateTo: 'ai-manager' },
};

describe('PermissionEvaluator Security Boundaries', () => {
  const approvalStore = new SqliteApprovalStore(':memory:');
  const evaluator = new PermissionEvaluator('/workspace', policy, approvalStore);

  it('blocks directory traversal escaping workspace root', async () => {
    await expect(
      evaluator.authorize({
        agent: devAgent,
        toolName: 'fs.read',
        riskLevel: 'LOW',
        args: { path: '../../etc/passwd' },
        taskId: 'tsk_1',
        traceId: 'trc_1',
      }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('blocks globally protected files such as .env and config/policies/**', async () => {
    await expect(
      evaluator.authorize({
        agent: {
          ...devAgent,
          permissionScope: { ...devAgent.permissionScope, fsReadPaths: ['**'] },
        },
        toolName: 'fs.read',
        riskLevel: 'LOW',
        args: { path: '.env' },
        taskId: 'tsk_1',
        traceId: 'trc_1',
      }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('blocks shell injection metacharacters even when base command is allowlisted', async () => {
    await expect(
      evaluator.authorize({
        agent: devAgent,
        toolName: 'shell.run_allowlisted',
        riskLevel: 'HIGH',
        args: { command: 'pnpm test && rm -rf /' },
        taskId: 'tsk_1',
        traceId: 'trc_1',
      }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('triggers ApprovalRequiredError for high-risk allowlisted shell execution', async () => {
    await expect(
      evaluator.authorize({
        agent: devAgent,
        toolName: 'shell.run_allowlisted',
        riskLevel: 'HIGH',
        args: { command: 'pnpm test' },
        taskId: 'tsk_1',
        traceId: 'trc_1',
      }),
    ).rejects.toBeInstanceOf(ApprovalRequiredError);
  });

  it('blocks SSRF metadata IP and non-allowlisted domains', async () => {
    await expect(
      evaluator.authorize({
        agent: devAgent,
        toolName: 'web.fetch_allowlisted',
        riskLevel: 'MEDIUM',
        args: { url: 'http://169.254.169.254/latest/meta-data' },
        taskId: 'tsk_1',
        traceId: 'trc_1',
      }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);

    await expect(
      evaluator.authorize({
        agent: devAgent,
        toolName: 'web.fetch_allowlisted',
        riskLevel: 'MEDIUM',
        args: { url: 'https://evil.example.com/payload' },
        taskId: 'tsk_1',
        traceId: 'trc_1',
      }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('denies tools outside agent allowedTools (RBAC)', async () => {
    await expect(
      evaluator.authorize({
        agent: devAgent,
        toolName: 'review.submit_verdict',
        riskLevel: 'LOW',
        args: {},
        taskId: 'tsk_1',
        traceId: 'trc_1',
      }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});
