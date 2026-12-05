import { DatabaseSync } from 'node:sqlite';
import type { Pool } from 'pg';
import {
  NotFoundError,
  type PlannedSubtask,
  TaskCycleError,
  type TaskPriority,
  type TaskRecord,
  type TaskStatus,
  ValidationError,
  generateId,
} from '@ai-workforce/shared';
import { openSqliteDb } from '@ai-workforce/audit-log';

export interface CreateTaskInput {
  parentTaskId?: string | null;
  rootDirectiveId?: string;
  key?: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  assignedAgentId?: string | null;
  priority?: TaskPriority;
  dependencies?: string[];
  status?: TaskStatus;
  maxCostUsd?: number;
  timeoutMs?: number;
}

export interface TaskStore {
  create(input: CreateTaskInput): Promise<TaskRecord>;
  get(taskId: string): Promise<TaskRecord>;
  listByDirective(directiveId: string): Promise<TaskRecord[]>;
  listAll(limit?: number): Promise<TaskRecord[]>;
  update(taskId: string, patch: Partial<TaskRecord>): Promise<TaskRecord>;
  enqueue(taskId: string): Promise<void>;
  claimNext(workerId: string): Promise<TaskRecord | null>;
  completeQueueItem(taskId: string): Promise<void>;
  recoverStaleLeases(staleBeforeIso: string): Promise<number>;
  close(): Promise<void>;
}

export class SqliteTaskStore implements TaskStore {
  private readonly db: DatabaseSync;

  constructor(sqlitePathOrDb: string | DatabaseSync) {
    this.db = typeof sqlitePathOrDb === 'string' ? openSqliteDb(sqlitePathOrDb) : sqlitePathOrDb;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        parent_task_id TEXT,
        root_directive_id TEXT NOT NULL,
        task_key TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        acceptance_criteria_json TEXT NOT NULL,
        assigned_agent_id TEXT,
        priority TEXT NOT NULL,
        dependencies_json TEXT NOT NULL,
        status TEXT NOT NULL,
        retry_count INTEGER NOT NULL DEFAULT 0,
        review_cycle_count INTEGER NOT NULL DEFAULT 0,
        max_cost_usd REAL NOT NULL,
        timeout_ms INTEGER NOT NULL,
        artifacts_json TEXT NOT NULL,
        output_summary TEXT,
        review_feedback TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_queue (
        task_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        worker_id TEXT,
        leased_at TEXT,
        enqueued_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_directive ON tasks(root_directive_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    `);
  }

  async create(input: CreateTaskInput): Promise<TaskRecord> {
    const id = generateId('tsk');
    const now = new Date().toISOString();
    const record: TaskRecord = {
      id,
      parentTaskId: input.parentTaskId ?? null,
      rootDirectiveId: input.rootDirectiveId ?? id,
      key: input.key ?? id,
      title: input.title,
      description: input.description,
      acceptanceCriteria: input.acceptanceCriteria,
      assignedAgentId: input.assignedAgentId ?? null,
      priority: input.priority ?? 'medium',
      dependencies: input.dependencies ?? [],
      status: input.status ?? 'CREATED',
      retryCount: 0,
      reviewCycleCount: 0,
      maxCostUsd: input.maxCostUsd ?? 0.5,
      timeoutMs: input.timeoutMs ?? 60000,
      artifacts: [],
      outputSummary: null,
      reviewFeedback: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    };

    this.db
      .prepare(
        `INSERT INTO tasks
         (id, parent_task_id, root_directive_id, task_key, title, description, acceptance_criteria_json,
          assigned_agent_id, priority, dependencies_json, status, retry_count, review_cycle_count,
          max_cost_usd, timeout_ms, artifacts_json, output_summary, review_feedback, error_message, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.parentTaskId,
        record.rootDirectiveId,
        record.key,
        record.title,
        record.description,
        JSON.stringify(record.acceptanceCriteria),
        record.assignedAgentId,
        record.priority,
        JSON.stringify(record.dependencies),
        record.status,
        record.retryCount,
        record.reviewCycleCount,
        record.maxCostUsd,
        record.timeoutMs,
        JSON.stringify(record.artifacts),
        record.outputSummary,
        record.reviewFeedback,
        record.errorMessage,
        record.createdAt,
        record.updatedAt,
      );

    return record;
  }

  async get(taskId: string): Promise<TaskRecord> {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId) as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError('Task', taskId);
    return this.mapRow(row);
  }

  async listByDirective(directiveId: string): Promise<TaskRecord[]> {
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE root_directive_id = ? ORDER BY created_at ASC`)
      .all(directiveId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  async listAll(limit = 200): Promise<TaskRecord[]> {
    const rows = this.db
      .prepare(`SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  async update(taskId: string, patch: Partial<TaskRecord>): Promise<TaskRecord> {
    const existing = await this.get(taskId);
    const updated: TaskRecord = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };

    this.db
      .prepare(
        `UPDATE tasks SET
          assigned_agent_id = ?, priority = ?, dependencies_json = ?, status = ?,
          retry_count = ?, review_cycle_count = ?, artifacts_json = ?,
          output_summary = ?, review_feedback = ?, error_message = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        updated.assignedAgentId,
        updated.priority,
        JSON.stringify(updated.dependencies),
        updated.status,
        updated.retryCount,
        updated.reviewCycleCount,
        JSON.stringify(updated.artifacts),
        updated.outputSummary,
        updated.reviewFeedback,
        updated.errorMessage,
        updated.updatedAt,
        taskId,
      );

    return updated;
  }

  async enqueue(taskId: string): Promise<void> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO task_queue (task_id, state, worker_id, leased_at, enqueued_at)
         VALUES (?, 'PENDING', NULL, NULL, ?)
         ON CONFLICT(task_id) DO UPDATE SET state = 'PENDING', worker_id = NULL, leased_at = NULL`,
      )
      .run(taskId, now);
  }

  async claimNext(workerId: string): Promise<TaskRecord | null> {
    const row = this.db
      .prepare(`SELECT task_id FROM task_queue WHERE state = 'PENDING' ORDER BY enqueued_at ASC LIMIT 1`)
      .get() as { task_id: string } | undefined;
    if (!row) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE task_queue SET state = 'LEASED', worker_id = ?, leased_at = ? WHERE task_id = ?`)
      .run(workerId, now, row.task_id);
    return this.get(row.task_id);
  }

  async completeQueueItem(taskId: string): Promise<void> {
    this.db.prepare(`DELETE FROM task_queue WHERE task_id = ?`).run(taskId);
  }

  async recoverStaleLeases(staleBeforeIso: string): Promise<number> {
    const result = this.db
      .prepare(`UPDATE task_queue SET state = 'PENDING', worker_id = NULL, leased_at = NULL WHERE state = 'LEASED' AND leased_at < ?`)
      .run(staleBeforeIso);
    return Number(result.changes);
  }

  async close(): Promise<void> {
    this.db.close();
  }

  private mapRow(row: Record<string, unknown>): TaskRecord {
    return {
      id: String(row.id),
      parentTaskId: row.parent_task_id ? String(row.parent_task_id) : null,
      rootDirectiveId: String(row.root_directive_id),
      key: String(row.task_key),
      title: String(row.title),
      description: String(row.description),
      acceptanceCriteria: JSON.parse(String(row.acceptance_criteria_json)) as string[],
      assignedAgentId: row.assigned_agent_id ? String(row.assigned_agent_id) : null,
      priority: row.priority as TaskPriority,
      dependencies: JSON.parse(String(row.dependencies_json)) as string[],
      status: row.status as TaskStatus,
      retryCount: Number(row.retry_count),
      reviewCycleCount: Number(row.review_cycle_count),
      maxCostUsd: Number(row.max_cost_usd),
      timeoutMs: Number(row.timeout_ms),
      artifacts: JSON.parse(String(row.artifacts_json)) as string[],
      outputSummary: row.output_summary ? String(row.output_summary) : null,
      reviewFeedback: row.review_feedback ? String(row.review_feedback) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}

export class PostgresTaskStore implements TaskStore {
  constructor(private readonly pool: Pool) {}

  async create(input: CreateTaskInput): Promise<TaskRecord> {
    const id = generateId('tsk');
    const now = new Date().toISOString();
    const record: TaskRecord = {
      id,
      parentTaskId: input.parentTaskId ?? null,
      rootDirectiveId: input.rootDirectiveId ?? id,
      key: input.key ?? id,
      title: input.title,
      description: input.description,
      acceptanceCriteria: input.acceptanceCriteria,
      assignedAgentId: input.assignedAgentId ?? null,
      priority: input.priority ?? 'medium',
      dependencies: input.dependencies ?? [],
      status: input.status ?? 'CREATED',
      retryCount: 0,
      reviewCycleCount: 0,
      maxCostUsd: input.maxCostUsd ?? 0.5,
      timeoutMs: input.timeoutMs ?? 60000,
      artifacts: [],
      outputSummary: null,
      reviewFeedback: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    };

    await this.pool.query(
      `INSERT INTO tasks
       (id, parent_task_id, root_directive_id, task_key, title, description, acceptance_criteria_json,
        assigned_agent_id, priority, dependencies_json, status, retry_count, review_cycle_count,
        max_cost_usd, timeout_ms, artifacts_json, output_summary, review_feedback, error_message, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [
        record.id,
        record.parentTaskId,
        record.rootDirectiveId,
        record.key,
        record.title,
        record.description,
        JSON.stringify(record.acceptanceCriteria),
        record.assignedAgentId,
        record.priority,
        JSON.stringify(record.dependencies),
        record.status,
        record.retryCount,
        record.reviewCycleCount,
        record.maxCostUsd,
        record.timeoutMs,
        JSON.stringify(record.artifacts),
        record.outputSummary,
        record.reviewFeedback,
        record.errorMessage,
        record.createdAt,
        record.updatedAt,
      ],
    );
    return record;
  }

  async get(taskId: string): Promise<TaskRecord> {
    const res = await this.pool.query(`SELECT * FROM tasks WHERE id = $1`, [taskId]);
    if (res.rows.length === 0) throw new NotFoundError('Task', taskId);
    return this.mapRow(res.rows[0] as Record<string, unknown>);
  }

  async listByDirective(directiveId: string): Promise<TaskRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM tasks WHERE root_directive_id = $1 ORDER BY created_at ASC`,
      [directiveId],
    );
    return res.rows.map((r: Record<string, unknown>) => this.mapRow(r));
  }

  async listAll(limit = 200): Promise<TaskRecord[]> {
    const res = await this.pool.query(`SELECT * FROM tasks ORDER BY created_at DESC LIMIT $1`, [limit]);
    return res.rows.map((r: Record<string, unknown>) => this.mapRow(r));
  }

  async update(taskId: string, patch: Partial<TaskRecord>): Promise<TaskRecord> {
    const existing = await this.get(taskId);
    const updated: TaskRecord = { ...existing, ...patch, updatedAt: new Date().toISOString() };
    await this.pool.query(
      `UPDATE tasks SET
        assigned_agent_id = $1, priority = $2, dependencies_json = $3, status = $4,
        retry_count = $5, review_cycle_count = $6, artifacts_json = $7,
        output_summary = $8, review_feedback = $9, error_message = $10, updated_at = $11
       WHERE id = $12`,
      [
        updated.assignedAgentId,
        updated.priority,
        JSON.stringify(updated.dependencies),
        updated.status,
        updated.retryCount,
        updated.reviewCycleCount,
        JSON.stringify(updated.artifacts),
        updated.outputSummary,
        updated.reviewFeedback,
        updated.errorMessage,
        updated.updatedAt,
        taskId,
      ],
    );
    return updated;
  }

  async enqueue(taskId: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO task_queue (task_id, state, worker_id, leased_at, enqueued_at)
       VALUES ($1, 'PENDING', NULL, NULL, NOW())
       ON CONFLICT (task_id) DO UPDATE SET state = 'PENDING', worker_id = NULL, leased_at = NULL`,
      [taskId],
    );
  }

  async claimNext(workerId: string): Promise<TaskRecord | null> {
    const res = await this.pool.query(
      `UPDATE task_queue SET state = 'LEASED', worker_id = $1, leased_at = NOW()
       WHERE task_id = (
         SELECT task_id FROM task_queue WHERE state = 'PENDING' ORDER BY enqueued_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED
       )
       RETURNING task_id`,
      [workerId],
    );
    if (res.rows.length === 0) return null;
    return this.get(String((res.rows[0] as Record<string, unknown>).task_id));
  }

  async completeQueueItem(taskId: string): Promise<void> {
    await this.pool.query(`DELETE FROM task_queue WHERE task_id = $1`, [taskId]);
  }

  async recoverStaleLeases(staleBeforeIso: string): Promise<number> {
    const res = await this.pool.query(
      `UPDATE task_queue SET state = 'PENDING', worker_id = NULL, leased_at = NULL
       WHERE state = 'LEASED' AND leased_at < $1`,
      [staleBeforeIso],
    );
    return res.rowCount ?? 0;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private mapRow(row: Record<string, unknown>): TaskRecord {
    const parseJson = <T>(val: unknown): T => (typeof val === 'string' ? (JSON.parse(val) as T) : (val as T));
    return {
      id: String(row.id),
      parentTaskId: row.parent_task_id ? String(row.parent_task_id) : null,
      rootDirectiveId: String(row.root_directive_id),
      key: String(row.task_key),
      title: String(row.title),
      description: String(row.description),
      acceptanceCriteria: parseJson<string[]>(row.acceptance_criteria_json),
      assignedAgentId: row.assigned_agent_id ? String(row.assigned_agent_id) : null,
      priority: row.priority as TaskPriority,
      dependencies: parseJson<string[]>(row.dependencies_json),
      status: row.status as TaskStatus,
      retryCount: Number(row.retry_count),
      reviewCycleCount: Number(row.review_cycle_count),
      maxCostUsd: Number(row.max_cost_usd),
      timeoutMs: Number(row.timeout_ms),
      artifacts: parseJson<string[]>(row.artifacts_json),
      outputSummary: row.output_summary ? String(row.output_summary) : null,
      reviewFeedback: row.review_feedback ? String(row.review_feedback) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }
}

export class DagScheduler {
  validateAcyclic(subtasks: PlannedSubtask[]): PlannedSubtask[] {
    const byKey = new Map<string, PlannedSubtask>();
    for (const st of subtasks) {
      if (byKey.has(st.key)) {
        throw new ValidationError(`Duplicate subtask key '${st.key}' in plan`);
      }
      byKey.set(st.key, st);
    }

    for (const st of subtasks) {
      for (const dep of st.dependencies) {
        if (!byKey.has(dep)) {
          throw new ValidationError(`Subtask '${st.key}' depends on unknown key '${dep}'`);
        }
      }
    }

    // Kahn's topological sort
    const inDegree = new Map<string, number>();
    const dependents = new Map<string, string[]>();
    for (const st of subtasks) {
      inDegree.set(st.key, st.dependencies.length);
      for (const dep of st.dependencies) {
        const list = dependents.get(dep) ?? [];
        list.push(st.key);
        dependents.set(dep, list);
      }
    }

    const queue = subtasks.filter((s) => (inDegree.get(s.key) ?? 0) === 0).map((s) => s.key);
    const ordered: PlannedSubtask[] = [];

    while (queue.length > 0) {
      const key = queue.shift()!;
      ordered.push(byKey.get(key)!);
      for (const nextKey of dependents.get(key) ?? []) {
        const deg = (inDegree.get(nextKey) ?? 0) - 1;
        inDegree.set(nextKey, deg);
        if (deg === 0) queue.push(nextKey);
      }
    }

    if (ordered.length !== subtasks.length) {
      throw new TaskCycleError('Cyclic dependency detected in task plan', {
        keys: subtasks.map((s) => s.key),
      });
    }

    return ordered;
  }

  getReadyTasks(tasks: TaskRecord[]): TaskRecord[] {
    const byKey = new Map(tasks.map((t) => [t.key, t]));
    return tasks.filter((t) => {
      if (t.status !== 'QUEUED' && t.status !== 'CHANGES_REQUESTED') return false;
      return t.dependencies.every((depKey) => byKey.get(depKey)?.status === 'COMPLETED');
    });
  }

  getNewlyBlockedTasks(tasks: TaskRecord[]): TaskRecord[] {
    const byKey = new Map(tasks.map((t) => [t.key, t]));
    const terminalFail = new Set<TaskStatus>(['FAILED', 'CANCELLED', 'BLOCKED']);
    return tasks.filter((t) => {
      if (t.status !== 'QUEUED') return false;
      return t.dependencies.some((depKey) => {
        const dep = byKey.get(depKey);
        return dep ? terminalFail.has(dep.status) : false;
      });
    });
  }
}
