import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { z } from 'zod';
import { WorkforceError } from '@ai-workforce/shared';
import type { WorkforceRuntime } from '@ai-workforce/orchestrator';

type RawBodyRequest = FastifyRequest & { rawBody?: string };

const DirectiveBodySchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  acceptanceCriteria: z.array(z.string().min(1)).optional(),
  maxCostUsd: z.number().positive().optional(),
  singleAgentId: z.string().optional(),
});

const AgentStatusBodySchema = z.object({
  enabled: z.boolean(),
});

const ApprovalDecisionSchema = z.object({
  decision: z.enum(['APPROVED', 'DENIED']),
  note: z.string().optional(),
});

const WebhookBodySchema = z.object({
  source: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  idempotencyKey: z.string().optional(),
  maxCostUsd: z.number().positive().optional(),
});

export async function buildApiServer(runtime: WorkforceRuntime): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  await app.register(cors, {
    origin: runtime.config.CORS_ORIGIN,
  });

  // Preserve exact raw payload string for HMAC-SHA256 webhook verification
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as RawBodyRequest).rawBody = String(body);
    try {
      const json = String(body).trim() ? JSON.parse(String(body)) : {};
      done(null, json);
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof WorkforceError) {
      const status =
        err.code === 'NOT_FOUND'
          ? 404
          : err.code === 'PERMISSION_DENIED'
            ? 403
            : err.code === 'VALIDATION_ERROR' || err.code === 'TASK_CYCLE_ERROR'
              ? 400
              : 422;
      return reply.status(status).send({ error: err.code, message: err.message, details: err.details });
    }
    return reply.status(500).send({ error: 'INTERNAL_ERROR', message: (err as Error).message });
  });

  app.get('/health', async () => ({
    ok: true,
    provider: runtime.config.AI_DEFAULT_PROVIDER,
    dialect: runtime.config.DB_DIALECT,
  }));

  app.get('/api/agents', async () => {
    return runtime.agentRegistry.list().map((a) => ({
      id: a.manifest.id,
      name: a.manifest.name,
      role: a.manifest.role,
      version: a.manifest.version,
      enabled: a.manifest.enabled,
      status: a.status,
      objective: a.manifest.objective,
      primaryProfile: a.manifest.modelPolicy.primaryProfile,
      allowedTools: a.manifest.allowedTools,
    }));
  });

  app.patch('/api/agents/:id/status', async (req) => {
    const { id } = req.params as { id: string };
    const body = AgentStatusBodySchema.parse(req.body);
    const updated = runtime.agentRegistry.setEnabled(id, body.enabled);
    return { id: updated.manifest.id, enabled: updated.manifest.enabled, status: updated.status };
  });

  app.post('/api/directives', async (req, reply) => {
    const body = DirectiveBodySchema.parse(req.body);
    const result = await runtime.orchestrator.submitDirective(body);
    return reply.status(201).send(result);
  });

  app.get('/api/tasks', async () => {
    return runtime.taskStore.listAll(200);
  });

  app.get('/api/tasks/:id', async (req) => {
    const { id } = req.params as { id: string };
    const task = await runtime.taskStore.get(id);
    const siblings = await runtime.taskStore.listByDirective(task.rootDirectiveId);
    return { task, directiveTasks: siblings };
  });

  app.get('/api/approvals', async (req) => {
    const { status } = req.query as { status?: 'PENDING' | 'APPROVED' | 'DENIED' };
    return runtime.approvalStore.list(status);
  });

  app.post('/api/approvals/:id/decide', async (req) => {
    const { id } = req.params as { id: string };
    const body = ApprovalDecisionSchema.parse(req.body);
    const decided = runtime.approvalStore.decide(id, body.decision, 'human-orchestrator', body.note);
    if (body.decision === 'APPROVED') {
      const task = await runtime.taskStore.get(decided.taskId);
      const resumed = await runtime.orchestrator.resumeDirective(task.rootDirectiveId, decided.id);
      return { approval: decided, resumed };
    }
    await runtime.taskStore.update(decided.taskId, {
      status: 'CANCELLED',
      errorMessage: 'Denied by Human Orchestrator',
    });
    return { approval: decided };
  });

  app.get('/api/audit', async (req) => {
    const { directiveId, limit } = req.query as { directiveId?: string; limit?: string };
    return runtime.auditStore.query({
      directiveId,
      limit: limit ? Number(limit) : 100,
    });
  });

  app.get('/api/audit/digest', async (req) => {
    const { directiveId } = req.query as { directiveId?: string };
    return runtime.auditStore.getDigest(directiveId);
  });

  app.post('/api/webhooks/trigger', async (req, reply) => {
    const rawBody = (req as RawBodyRequest).rawBody ?? JSON.stringify(req.body ?? {});
    const signature = req.headers['x-workforce-signature'] as string | undefined;
    if (!runtime.webhookDispatcher.verifySignature(rawBody, signature)) {
      return reply.status(401).send({ error: 'INVALID_SIGNATURE', message: 'Invalid HMAC-SHA256 signature' });
    }
    const body = WebhookBodySchema.parse(req.body);
    const outcome = await runtime.webhookDispatcher.handleTrigger(body);
    return reply.status(outcome.deduplicated ? 200 : 202).send(outcome);
  });

  app.get('/api/events', async (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    const listener = (event: unknown) => {
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    runtime.orchestrator.on('workforce-event', listener);
    req.raw.on('close', () => {
      runtime.orchestrator.off('workforce-event', listener);
    });
    return reply;
  });

  return app;
}
