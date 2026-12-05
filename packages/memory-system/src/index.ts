import { DatabaseSync } from 'node:sqlite';
import type { Pool } from 'pg';
import {
  type AgentManifest,
  type LLMMessage,
  PermissionDeniedError,
  generateId,
} from '@ai-workforce/shared';
import type { EmbeddingProvider } from '@ai-workforce/ai-provider';
import { openSqliteDb } from '@ai-workforce/audit-log';

export interface EpisodicEntry {
  id: string;
  namespace: string;
  directiveId: string;
  taskId: string;
  agentId: string;
  summary: string;
  outcome: 'COMPLETED' | 'FAILED' | 'CHANGES_REQUESTED';
  createdAt: string;
}

export interface SemanticEntry {
  id: string;
  namespace: string;
  title: string;
  content: string;
  sourceTaskId: string | null;
  verified: boolean;
  embedding: number[] | null;
  createdAt: string;
}

export class WorkingMemoryStore {
  private readonly sessions = new Map<string, LLMMessage[]>();

  get(runId: string): LLMMessage[] {
    return [...(this.sessions.get(runId) ?? [])];
  }

  append(runId: string, message: LLMMessage): void {
    const list = this.sessions.get(runId) ?? [];
    list.push(message);
    this.sessions.set(runId, list);
  }

  clear(runId: string): void {
    this.sessions.delete(runId);
  }
}

export interface PersistentMemoryStore {
  saveEpisodic(entry: Omit<EpisodicEntry, 'id' | 'createdAt'>): Promise<EpisodicEntry>;
  queryEpisodic(namespaces: string[], directiveId?: string, limit?: number): Promise<EpisodicEntry[]>;
  saveSemantic(entry: Omit<SemanticEntry, 'id' | 'createdAt'>): Promise<SemanticEntry>;
  searchSemantic(namespaces: string[], query: string, queryEmbedding?: number[], limit?: number): Promise<SemanticEntry[]>;
  invalidateSemantic(id: string): Promise<void>;
  close(): Promise<void>;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export class SqliteMemoryStore implements PersistentMemoryStore {
  private readonly db: DatabaseSync;

  constructor(sqlitePathOrDb: string | DatabaseSync) {
    this.db = typeof sqlitePathOrDb === 'string' ? openSqliteDb(sqlitePathOrDb) : sqlitePathOrDb;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS episodic_memory (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        directive_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        outcome TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS semantic_memory (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        source_task_id TEXT,
        verified INTEGER NOT NULL DEFAULT 0,
        embedding_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_episodic_ns ON episodic_memory(namespace, directive_id);
      CREATE INDEX IF NOT EXISTS idx_semantic_ns ON semantic_memory(namespace, verified);
    `);
  }

  async saveEpisodic(input: Omit<EpisodicEntry, 'id' | 'createdAt'>): Promise<EpisodicEntry> {
    const entry: EpisodicEntry = {
      id: generateId('epi'),
      createdAt: new Date().toISOString(),
      ...input,
    };
    this.db
      .prepare(
        `INSERT INTO episodic_memory (id, namespace, directive_id, task_id, agent_id, summary, outcome, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.namespace,
        entry.directiveId,
        entry.taskId,
        entry.agentId,
        entry.summary,
        entry.outcome,
        entry.createdAt,
      );
    return entry;
  }

  async queryEpisodic(namespaces: string[], directiveId?: string, limit = 15): Promise<EpisodicEntry[]> {
    if (namespaces.length === 0) return [];
    const placeholders = namespaces.map(() => '?').join(', ');
    const params: Array<string | number> = [...namespaces];
    let sql = `SELECT * FROM episodic_memory WHERE namespace IN (${placeholders})`;
    if (directiveId) {
      sql += ` AND directive_id = ?`;
      params.push(directiveId);
    }
    sql += ` ORDER BY created_at DESC LIMIT ?`;
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      namespace: String(r.namespace),
      directiveId: String(r.directive_id),
      taskId: String(r.task_id),
      agentId: String(r.agent_id),
      summary: String(r.summary),
      outcome: r.outcome as EpisodicEntry['outcome'],
      createdAt: String(r.created_at),
    }));
  }

  async saveSemantic(input: Omit<SemanticEntry, 'id' | 'createdAt'>): Promise<SemanticEntry> {
    const entry: SemanticEntry = {
      id: generateId('sem'),
      createdAt: new Date().toISOString(),
      ...input,
    };
    this.db
      .prepare(
        `INSERT INTO semantic_memory (id, namespace, title, content, source_task_id, verified, embedding_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.namespace,
        entry.title,
        entry.content,
        entry.sourceTaskId,
        entry.verified ? 1 : 0,
        entry.embedding ? JSON.stringify(entry.embedding) : null,
        entry.createdAt,
      );
    return entry;
  }

  async searchSemantic(
    namespaces: string[],
    query: string,
    queryEmbedding?: number[],
    limit = 5,
  ): Promise<SemanticEntry[]> {
    if (namespaces.length === 0) return [];
    const placeholders = namespaces.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT * FROM semantic_memory WHERE namespace IN (${placeholders}) AND verified = 1 ORDER BY created_at DESC LIMIT 200`,
      )
      .all(...namespaces) as Array<Record<string, unknown>>;

    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 2);

    const scored = rows.map((r) => {
      const emb = r.embedding_json ? (JSON.parse(String(r.embedding_json)) as number[]) : null;
      const entry: SemanticEntry = {
        id: String(r.id),
        namespace: String(r.namespace),
        title: String(r.title),
        content: String(r.content),
        sourceTaskId: r.source_task_id ? String(r.source_task_id) : null,
        verified: Boolean(r.verified),
        embedding: emb,
        createdAt: String(r.created_at),
      };
      const text = `${entry.title} ${entry.content}`.toLowerCase();
      const keywordHits = terms.filter((t) => text.includes(t)).length;
      const keywordScore = terms.length > 0 ? keywordHits / terms.length : 0;
      const vecScore = queryEmbedding && emb ? cosineSimilarity(queryEmbedding, emb) : 0;
      const score = queryEmbedding && emb ? vecScore * 0.7 + keywordScore * 0.3 : keywordScore;
      return { entry, score };
    });

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.entry);
  }

  async invalidateSemantic(id: string): Promise<void> {
    this.db.prepare(`UPDATE semantic_memory SET verified = 0 WHERE id = ?`).run(id);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

export class PostgresMemoryStore implements PersistentMemoryStore {
  constructor(private readonly pool: Pool) {}

  async saveEpisodic(input: Omit<EpisodicEntry, 'id' | 'createdAt'>): Promise<EpisodicEntry> {
    const entry: EpisodicEntry = {
      id: generateId('epi'),
      createdAt: new Date().toISOString(),
      ...input,
    };
    await this.pool.query(
      `INSERT INTO episodic_memory (id, namespace, directive_id, task_id, agent_id, summary, outcome, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        entry.id,
        entry.namespace,
        entry.directiveId,
        entry.taskId,
        entry.agentId,
        entry.summary,
        entry.outcome,
        entry.createdAt,
      ],
    );
    return entry;
  }

  async queryEpisodic(namespaces: string[], directiveId?: string, limit = 15): Promise<EpisodicEntry[]> {
    if (namespaces.length === 0) return [];
    const params: unknown[] = [namespaces];
    let sql = `SELECT * FROM episodic_memory WHERE namespace = ANY($1::text[])`;
    if (directiveId) {
      params.push(directiveId);
      sql += ` AND directive_id = $2`;
    }
    params.push(limit);
    sql += ` ORDER BY created_at DESC LIMIT $${params.length}`;
    const res = await this.pool.query(sql, params);
    return res.rows.map((r: Record<string, unknown>) => ({
      id: String(r.id),
      namespace: String(r.namespace),
      directiveId: String(r.directive_id),
      taskId: String(r.task_id),
      agentId: String(r.agent_id),
      summary: String(r.summary),
      outcome: r.outcome as EpisodicEntry['outcome'],
      createdAt: new Date(String(r.created_at)).toISOString(),
    }));
  }

  async saveSemantic(input: Omit<SemanticEntry, 'id' | 'createdAt'>): Promise<SemanticEntry> {
    const entry: SemanticEntry = {
      id: generateId('sem'),
      createdAt: new Date().toISOString(),
      ...input,
    };
    const vectorLiteral = entry.embedding ? `[${entry.embedding.join(',')}]` : null;
    await this.pool.query(
      `INSERT INTO semantic_memory (id, namespace, title, content, source_task_id, verified, embedding, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::vector, $8)`,
      [
        entry.id,
        entry.namespace,
        entry.title,
        entry.content,
        entry.sourceTaskId,
        entry.verified,
        vectorLiteral,
        entry.createdAt,
      ],
    );
    return entry;
  }

  async searchSemantic(
    namespaces: string[],
    query: string,
    queryEmbedding?: number[],
    limit = 5,
  ): Promise<SemanticEntry[]> {
    if (namespaces.length === 0) return [];
    if (queryEmbedding && queryEmbedding.length > 0) {
      const vectorLiteral = `[${queryEmbedding.join(',')}]`;
      const res = await this.pool.query(
        `SELECT id, namespace, title, content, source_task_id, verified, created_at
         FROM semantic_memory
         WHERE namespace = ANY($1::text[]) AND verified = TRUE
         ORDER BY embedding <=> $2::vector ASC
         LIMIT $3`,
        [namespaces, vectorLiteral, limit],
      );
      return res.rows.map((r: Record<string, unknown>) => ({
        id: String(r.id),
        namespace: String(r.namespace),
        title: String(r.title),
        content: String(r.content),
        sourceTaskId: r.source_task_id ? String(r.source_task_id) : null,
        verified: Boolean(r.verified),
        embedding: null,
        createdAt: new Date(String(r.created_at)).toISOString(),
      }));
    }

    const res = await this.pool.query(
      `SELECT id, namespace, title, content, source_task_id, verified, created_at
       FROM semantic_memory
       WHERE namespace = ANY($1::text[]) AND verified = TRUE
         AND (title ILIKE $2 OR content ILIKE $2)
       ORDER BY created_at DESC LIMIT $3`,
      [namespaces, `%${query}%`, limit],
    );
    return res.rows.map((r: Record<string, unknown>) => ({
      id: String(r.id),
      namespace: String(r.namespace),
      title: String(r.title),
      content: String(r.content),
      sourceTaskId: r.source_task_id ? String(r.source_task_id) : null,
      verified: Boolean(r.verified),
      embedding: null,
      createdAt: new Date(String(r.created_at)).toISOString(),
    }));
  }

  async invalidateSemantic(id: string): Promise<void> {
    await this.pool.query(`UPDATE semantic_memory SET verified = FALSE WHERE id = $1`, [id]);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export class MemoryService {
  readonly working = new WorkingMemoryStore();

  constructor(
    private readonly persistent: PersistentMemoryStore,
    private readonly embedder?: EmbeddingProvider,
  ) {}

  async readForAgent(
    agent: AgentManifest,
    options: { query?: string; directiveId?: string; limit?: number },
  ): Promise<{ episodic: EpisodicEntry[]; semantic: SemanticEntry[] }> {
    const namespaces = agent.memoryScope.readNamespaces;
    if (namespaces.length === 0) {
      return { episodic: [], semantic: [] };
    }

    const episodic = await this.persistent.queryEpisodic(namespaces, options.directiveId, options.limit ?? 10);
    let semantic: SemanticEntry[] = [];
    if (options.query) {
      const emb = this.embedder ? await this.embedder.embed(options.query).catch(() => undefined) : undefined;
      semantic = await this.persistent.searchSemantic(namespaces, options.query, emb, options.limit ?? 5);
    }
    return { episodic, semantic };
  }

  async writeEpisodic(
    agent: AgentManifest,
    namespace: string,
    input: { directiveId: string; taskId: string; summary: string; outcome: EpisodicEntry['outcome'] },
  ): Promise<EpisodicEntry> {
    if (!agent.memoryScope.writeNamespaces.includes(namespace)) {
      throw new PermissionDeniedError(
        `Agent '${agent.id}' lacks write permission to memory namespace '${namespace}'`,
      );
    }
    return this.persistent.saveEpisodic({
      namespace,
      directiveId: input.directiveId,
      taskId: input.taskId,
      agentId: agent.id,
      summary: input.summary,
      outcome: input.outcome,
    });
  }

  async writeSemantic(
    agent: AgentManifest,
    namespace: string,
    input: { title: string; content: string; sourceTaskId?: string; verified?: boolean },
  ): Promise<SemanticEntry> {
    if (!agent.memoryScope.writeNamespaces.includes(namespace)) {
      throw new PermissionDeniedError(
        `Agent '${agent.id}' lacks write permission to semantic namespace '${namespace}'`,
      );
    }
    const embedding = this.embedder ? await this.embedder.embed(`${input.title}\n${input.content}`).catch(() => null) : null;
    return this.persistent.saveSemantic({
      namespace,
      title: input.title,
      content: input.content,
      sourceTaskId: input.sourceTaskId ?? null,
      verified: input.verified ?? true,
      embedding,
    });
  }

  async close(): Promise<void> {
    await this.persistent.close();
  }
}
