import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import {
  type AuditEvent,
  createLogger,
  generateId,
  sanitizeSecrets,
} from '@ai-workforce/shared';

export interface AuditFilter {
  directiveId?: string;
  taskId?: string;
  agentId?: string;
  status?: AuditEvent['status'];
  limit?: number;
}

export interface AuditDigest {
  totalEvents: number;
  deniedCount: number;
  errorCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  byAgent: Record<string, { events: number; tokens: number; costUsd: number }>;
}

export interface AuditStore {
  record(event: Omit<AuditEvent, 'id' | 'timestamp'>): Promise<AuditEvent>;
  query(filter?: AuditFilter): Promise<AuditEvent[]>;
  getDigest(directiveId?: string): Promise<AuditDigest>;
  getDailyCostUsd(isoDatePrefix?: string): Promise<number>;
  close(): Promise<void>;
}

export function openSqliteDb(sqlitePath: string): DatabaseSync {
  if (sqlitePath !== ':memory:') {
    fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
  }
  const db = new DatabaseSync(sqlitePath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  return db;
}

function aggregateDigest(events: AuditEvent[]): AuditDigest {
  const byAgent: AuditDigest['byAgent'] = {};
  let deniedCount = 0;
  let errorCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;

  for (const ev of events) {
    if (ev.status === 'DENIED') deniedCount += 1;
    if (ev.status === 'ERROR') errorCount += 1;
    totalInputTokens += ev.inputTokens;
    totalOutputTokens += ev.outputTokens;
    totalCostUsd += ev.costUsd;

    if (ev.agentId) {
      const entry = (byAgent[ev.agentId] ??= { events: 0, tokens: 0, costUsd: 0 });
      entry.events += 1;
      entry.tokens += ev.inputTokens + ev.outputTokens;
      entry.costUsd += ev.costUsd;
    }
  }

  return {
    totalEvents: events.length,
    deniedCount,
    errorCount,
    totalInputTokens,
    totalOutputTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    byAgent,
  };
}

export class SqliteAuditStore implements AuditStore {
  private readonly db: DatabaseSync;
  private readonly logger = createLogger('audit-log');

  constructor(sqlitePathOrDb: string | DatabaseSync) {
    this.db = typeof sqlitePathOrDb === 'string' ? openSqliteDb(sqlitePathOrDb) : sqlitePathOrDb;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        directive_id TEXT,
        task_id TEXT,
        agent_id TEXT,
        actor_type TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        details_json TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_audit_directive ON audit_logs(directive_id);
      CREATE INDEX IF NOT EXISTS idx_audit_task ON audit_logs(task_id);
      CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_logs(timestamp);
    `);
  }

  async record(input: Omit<AuditEvent, 'id' | 'timestamp'>): Promise<AuditEvent> {
    const event: AuditEvent = {
      id: generateId('aud'),
      timestamp: new Date().toISOString(),
      ...input,
      details: sanitizeSecrets(input.details) as Record<string, unknown>,
    };

    this.db
      .prepare(
        `INSERT INTO audit_logs
         (id, timestamp, trace_id, directive_id, task_id, agent_id, actor_type, action, status, details_json, input_tokens, output_tokens, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        event.timestamp,
        event.traceId,
        event.directiveId,
        event.taskId,
        event.agentId,
        event.actorType,
        event.action,
        event.status,
        JSON.stringify(event.details),
        event.inputTokens,
        event.outputTokens,
        event.costUsd,
      );

    this.logger.debug({ action: event.action, status: event.status, agentId: event.agentId }, 'Audit event recorded');
    return event;
  }

  async query(filter: AuditFilter = {}): Promise<AuditEvent[]> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.directiveId) {
      clauses.push('directive_id = ?');
      params.push(filter.directiveId);
    }
    if (filter.taskId) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.agentId) {
      clauses.push('agent_id = ?');
      params.push(filter.agentId);
    }
    if (filter.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter.limit ?? 200;
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM audit_logs ${where} ORDER BY timestamp DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      id: String(row.id),
      timestamp: String(row.timestamp),
      traceId: String(row.trace_id),
      directiveId: row.directive_id ? String(row.directive_id) : null,
      taskId: row.task_id ? String(row.task_id) : null,
      agentId: row.agent_id ? String(row.agent_id) : null,
      actorType: row.actor_type as AuditEvent['actorType'],
      action: String(row.action),
      status: row.status as AuditEvent['status'],
      details: JSON.parse(String(row.details_json)) as Record<string, unknown>,
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      costUsd: Number(row.cost_usd),
    }));
  }

  async getDigest(directiveId?: string): Promise<AuditDigest> {
    const events = await this.query({ directiveId, limit: 5000 });
    return aggregateDigest(events);
  }

  async getDailyCostUsd(isoDatePrefix = new Date().toISOString().slice(0, 10)): Promise<number> {
    const row = this.db
      .prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS total FROM audit_logs WHERE timestamp LIKE ?`)
      .get(`${isoDatePrefix}%`) as { total: number } | undefined;
    return Number((row?.total ?? 0).toFixed(6));
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

export class PostgresAuditStore implements AuditStore {
  constructor(private readonly pool: Pool) {}

  async record(input: Omit<AuditEvent, 'id' | 'timestamp'>): Promise<AuditEvent> {
    const event: AuditEvent = {
      id: generateId('aud'),
      timestamp: new Date().toISOString(),
      ...input,
      details: sanitizeSecrets(input.details) as Record<string, unknown>,
    };

    await this.pool.query(
      `INSERT INTO audit_logs
       (id, timestamp, trace_id, directive_id, task_id, agent_id, actor_type, action, status, details_json, input_tokens, output_tokens, cost_usd)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        event.id,
        event.timestamp,
        event.traceId,
        event.directiveId,
        event.taskId,
        event.agentId,
        event.actorType,
        event.action,
        event.status,
        JSON.stringify(event.details),
        event.inputTokens,
        event.outputTokens,
        event.costUsd,
      ],
    );
    return event;
  }

  async query(filter: AuditFilter = {}): Promise<AuditEvent[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.directiveId) {
      params.push(filter.directiveId);
      clauses.push(`directive_id = $${params.length}`);
    }
    if (filter.taskId) {
      params.push(filter.taskId);
      clauses.push(`task_id = $${params.length}`);
    }
    if (filter.agentId) {
      params.push(filter.agentId);
      clauses.push(`agent_id = $${params.length}`);
    }
    if (filter.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(filter.limit ?? 200);
    const res = await this.pool.query(
      `SELECT * FROM audit_logs ${where} ORDER BY timestamp DESC LIMIT $${params.length}`,
      params,
    );

    return res.rows.map((row: Record<string, unknown>) => ({
      id: String(row.id),
      timestamp: new Date(String(row.timestamp)).toISOString(),
      traceId: String(row.trace_id),
      directiveId: row.directive_id ? String(row.directive_id) : null,
      taskId: row.task_id ? String(row.task_id) : null,
      agentId: row.agent_id ? String(row.agent_id) : null,
      actorType: row.actor_type as AuditEvent['actorType'],
      action: String(row.action),
      status: row.status as AuditEvent['status'],
      details:
        typeof row.details_json === 'string'
          ? (JSON.parse(row.details_json) as Record<string, unknown>)
          : (row.details_json as Record<string, unknown>),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      costUsd: Number(row.cost_usd),
    }));
  }

  async getDigest(directiveId?: string): Promise<AuditDigest> {
    const events = await this.query({ directiveId, limit: 5000 });
    return aggregateDigest(events);
  }

  async getDailyCostUsd(isoDatePrefix = new Date().toISOString().slice(0, 10)): Promise<number> {
    const res = await this.pool.query(
      `SELECT COALESCE(SUM(cost_usd), 0) AS total FROM audit_logs WHERE timestamp::text LIKE $1`,
      [`${isoDatePrefix}%`],
    );
    return Number(Number(res.rows[0]?.total ?? 0).toFixed(6));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export interface LangfuseConfig {
  enabled: boolean;
  baseUrl: string;
  publicKey: string;
  secretKey: string;
}

export class LangfuseTelemetryExporter {
  private readonly logger = createLogger('langfuse-exporter');

  constructor(private readonly config: LangfuseConfig) {}

  async emitSpan(span: {
    traceId: string;
    name: string;
    agentId?: string;
    modelId?: string;
    inputTokens?: number;
    outputTokens?: number;
    costUsd?: number;
    latencyMs?: number;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    if (!this.config.enabled || !this.config.publicKey || !this.config.secretKey) {
      return;
    }

    const auth = Buffer.from(`${this.config.publicKey}:${this.config.secretKey}`).toString('base64');
    try {
      const response = await fetch(`${this.config.baseUrl.replace(/\/$/, '')}/api/public/ingestion`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Basic ${auth}`,
        },
        body: JSON.stringify({
          batch: [
            {
              id: generateId('lf'),
              type: 'generation-create',
              timestamp: new Date().toISOString(),
              body: {
                traceId: span.traceId,
                name: span.name,
                model: span.modelId,
                usage: {
                  input: span.inputTokens ?? 0,
                  output: span.outputTokens ?? 0,
                  totalCost: span.costUsd ?? 0,
                },
                metadata: sanitizeSecrets({ agentId: span.agentId, latencyMs: span.latencyMs, ...span.metadata }),
              },
            },
          ],
        }),
      });
      if (!response.ok) {
        this.logger.warn({ status: response.status }, 'Langfuse ingestion returned non-OK status');
      }
    } catch (error) {
      this.logger.warn({ err: (error as Error).message }, 'Failed to push telemetry span to Langfuse');
    }
  }
}
