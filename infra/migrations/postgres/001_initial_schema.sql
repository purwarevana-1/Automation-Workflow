-- AI Workforce PostgreSQL Schema (Phase 3+)
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  parent_task_id TEXT,
  root_directive_id TEXT NOT NULL,
  task_key TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  acceptance_criteria_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  assigned_agent_id TEXT,
  priority TEXT NOT NULL,
  dependencies_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  review_cycle_count INTEGER NOT NULL DEFAULT 0,
  max_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0.5,
  timeout_ms INTEGER NOT NULL DEFAULT 60000,
  artifacts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  output_summary TEXT,
  review_feedback TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tasks_directive ON tasks(root_directive_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);

CREATE TABLE IF NOT EXISTS task_queue (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  worker_id TEXT,
  leased_at TIMESTAMPTZ,
  enqueued_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  trace_id TEXT NOT NULL,
  directive_id TEXT,
  task_id TEXT,
  agent_id TEXT,
  actor_type TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_audit_directive ON audit_logs(directive_id);
CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_logs(timestamp DESC);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  action_summary TEXT NOT NULL,
  arguments_json JSONB NOT NULL,
  risk_level TEXT NOT NULL,
  status TEXT NOT NULL,
  decided_by TEXT,
  decision_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS episodic_memory (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  directive_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  outcome TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_episodic_ns ON episodic_memory(namespace, directive_id);

CREATE TABLE IF NOT EXISTS semantic_memory (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source_task_id TEXT,
  verified BOOLEAN NOT NULL DEFAULT TRUE,
  embedding vector(768),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_semantic_ns ON semantic_memory(namespace, verified);
