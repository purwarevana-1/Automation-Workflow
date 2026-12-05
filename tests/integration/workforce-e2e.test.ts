import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PermissionDeniedError } from '@ai-workforce/shared';
import { createWorkforceRuntime, type WorkforceRuntime } from '@ai-workforce/orchestrator';
import { buildApiServer } from '../../apps/api-server/src/app.js';

function setupTempWorkspace(): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workforce-test-'));
  const repoRoot = path.resolve(__dirname, '../..');
  fs.cpSync(path.join(repoRoot, 'config'), path.join(tmp, 'config'), { recursive: true });
  return tmp;
}

describe('AI Workforce End-to-End Integration', () => {
  const cleanupDirs: string[] = [];
  const runtimes: WorkforceRuntime[] = [];

  afterEach(async () => {
    for (const r of runtimes) await r.shutdown();
    runtimes.length = 0;
    for (const d of cleanupDirs) fs.rmSync(d, { recursive: true, force: true });
    cleanupDirs.length = 0;
  });

  it('Phase 1: executes single agent with scoped fs.write tool and records audit log', async () => {
    const tmp = setupTempWorkspace();
    cleanupDirs.push(tmp);

    const runtime = createWorkforceRuntime({
      rootDir: tmp,
      sqlitePath: path.join(tmp, 'data', 'test.db'),
      defaultProvider: 'mock',
    });
    runtimes.push(runtime);

    let step = 0;
    runtime.mockProvider.setDefaultHandler(async () => {
      step += 1;
      if (step === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_1',
              name: 'fs.write',
              arguments: {
                path: 'artifacts/research/summary.md',
                content: '# Research Notes\nVerified findings.',
              },
            },
          ],
        };
      }
      return { content: 'Research artifact created at artifacts/research/summary.md.' };
    });

    const result = await runtime.orchestrator.submitDirective({
      title: 'Research PostgreSQL pgvector',
      description: 'Write a summary in artifacts/research/summary.md',
      singleAgentId: 'ai-researcher',
    });

    expect(result.status).toBe('COMPLETED');
    expect(result.subtasks[0]?.artifacts).toContain('artifacts/research/summary.md');
    expect(fs.existsSync(path.join(tmp, 'artifacts', 'research', 'summary.md'))).toBe(true);

    const digest = await runtime.auditStore.getDigest(result.directiveId);
    expect(digest.totalEvents).toBeGreaterThanOrEqual(3);
  });

  it('Phase 2: runs full multi-agent DAG with QA rejection -> revision -> pass -> Secretary report', async () => {
    const tmp = setupTempWorkspace();
    cleanupDirs.push(tmp);

    const runtime = createWorkforceRuntime({
      rootDir: tmp,
      sqlitePath: path.join(tmp, 'data', 'test.db'),
      defaultProvider: 'mock',
    });
    runtimes.push(runtime);

    let qaAttempt = 0;
    runtime.mockProvider.setDefaultHandler(async (req) => {
      if (req.agentId === 'ai-manager') {
        return {
          content: JSON.stringify({
            summary: 'Two-step engineering plan',
            subtasks: [
              {
                key: 'research',
                title: 'Research requirements',
                description: 'Analyze requirements',
                assignedAgentId: 'ai-researcher',
                dependencies: [],
                acceptanceCriteria: ['Requirements documented'],
                priority: 'medium',
              },
              {
                key: 'implement',
                title: 'Write module artifact',
                description: 'Create code artifact',
                assignedAgentId: 'ai-developer',
                dependencies: ['research'],
                acceptanceCriteria: ['Code artifact created and tested'],
                priority: 'high',
              },
            ],
          }),
        };
      }

      if (req.agentId === 'ai-qa-engineer') {
        qaAttempt += 1;
        // Reject the developer's first submission, then pass on revision
        if (qaAttempt === 2) {
          return {
            content: JSON.stringify({
              verdict: 'CHANGES_REQUESTED',
              score: 55,
              findings: ['Missing edge case handling'],
              summary: 'Please address edge case handling.',
            }),
          };
        }
        return {
          content: JSON.stringify({
            verdict: 'PASS',
            score: 95,
            findings: [],
            summary: 'Looks solid.',
          }),
        };
      }

      if (req.agentId === 'ai-secretary') {
        return {
          content: '# Executive Report\nAll subtasks completed after QA verification.',
        };
      }

      return { content: `Completed by ${req.agentId}` };
    });

    const result = await runtime.orchestrator.submitDirective({
      title: 'Build feature X',
      description: 'Research and implement feature X with QA validation',
    });

    expect(result.status).toBe('COMPLETED');
    expect(result.subtasks).toHaveLength(2);
    const devTask = result.subtasks.find((s) => s.key === 'implement');
    expect(devTask?.status).toBe('COMPLETED');
    expect(devTask?.reviewCycleCount).toBe(1);
    expect(result.executiveReport).toContain('Executive Report');
  });

  it('Phase 2/3: enforces QA self-approval ban and memory namespace isolation', async () => {
    const tmp = setupTempWorkspace();
    cleanupDirs.push(tmp);

    const runtime = createWorkforceRuntime({
      rootDir: tmp,
      sqlitePath: path.join(tmp, 'data', 'test.db'),
      defaultProvider: 'mock',
    });
    runtimes.push(runtime);

    const qaAgent = runtime.agentRegistry.get('ai-qa-engineer').manifest;
    await expect(
      runtime.memoryService.writeSemantic(qaAgent, 'semantic:verified', {
        title: 'Unauthorized',
        content: 'Should fail',
      }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);

    const selfTask = await runtime.taskStore.create({
      title: 'QA own work',
      description: 'Invalid self-review',
      acceptanceCriteria: ['None'],
      assignedAgentId: 'ai-qa-engineer',
    });
    await expect(
      runtime.reviewEngine.reviewTask(selfTask, 'Self output', [], 'trc_self'),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('Phase 4: API server verifies HMAC-SHA256 webhook signature and deduplicates idempotency keys', async () => {
    const tmp = setupTempWorkspace();
    cleanupDirs.push(tmp);

    const runtime = createWorkforceRuntime({
      rootDir: tmp,
      sqlitePath: path.join(tmp, 'data', 'test.db'),
      defaultProvider: 'mock',
    });
    runtimes.push(runtime);

    const app = await buildApiServer(runtime);

    const payload = JSON.stringify({
      source: 'n8n-cron',
      title: 'Nightly Check',
      description: 'Summarize daily status',
      idempotencyKey: 'nightly-2026-12-05',
    });

    // Unauthorized without valid signature
    const badRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/trigger',
      headers: { 'content-type': 'application/json', 'x-workforce-signature': 'sha256=invalid' },
      payload,
    });
    expect(badRes.statusCode).toBe(401);

    const sig =
      'sha256=' +
      createHmac('sha256', runtime.config.HMAC_WEBHOOK_SECRET).update(payload).digest('hex');

    const okRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/trigger',
      headers: { 'content-type': 'application/json', 'x-workforce-signature': sig },
      payload,
    });
    expect(okRes.statusCode).toBe(202);
    const body1 = okRes.json() as { deduplicated: boolean; directiveId: string };
    expect(body1.deduplicated).toBe(false);

    // Replay with same idempotencyKey
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/trigger',
      headers: { 'content-type': 'application/json', 'x-workforce-signature': sig },
      payload,
    });
    expect(dupRes.statusCode).toBe(200);
    const body2 = dupRes.json() as { deduplicated: boolean; directiveId: string };
    expect(body2.deduplicated).toBe(true);
    expect(body2.directiveId).toBe(body1.directiveId);

    await app.close();
  });
});
