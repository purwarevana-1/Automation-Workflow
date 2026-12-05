import pino from 'pino';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const SECRET_KEY_PATTERN = /(api[-_]?key|secret|token|password|authorization|credential)/i;

export function sanitizeSecrets(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSecrets(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_PATTERN.test(k) ? '[REDACTED]' : sanitizeSecrets(v);
    }
    return out;
  }
  return value;
}

export function createLogger(name: string, level = process.env.LOG_LEVEL ?? 'info'): pino.Logger {
  return pino({
    name,
    level,
    redact: {
      paths: ['*.apiKey', '*.secret', '*.token', '*.password', '*.GEMINI_API_KEY'],
      censor: '[REDACTED]',
    },
  });
}

export function generateId(prefix?: string): string {
  const raw = randomUUID();
  return prefix ? `${prefix}_${raw.slice(0, 12)}` : raw;
}

export function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n...[truncated ${omitted} chars]`;
}

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.string().default('info'),
  WORKFORCE_ROOT: z.string().optional(),
  ARTIFACTS_DIR: z.string().default('artifacts'),
  AI_DEFAULT_PROVIDER: z.enum(['ollama', 'gemini', 'mock']).default('mock'),
  OLLAMA_BASE_URL: z.string().default('http://localhost:11434'),
  OLLAMA_MODEL_FAST: z.string().default('llama3.1:8b'),
  OLLAMA_MODEL_CODER: z.string().default('qwen2.5-coder:7b'),
  OLLAMA_EMBEDDING_MODEL: z.string().default('nomic-embed-text'),
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL_BALANCED: z.string().default('gemini-2.5-flash'),
  GEMINI_MODEL_REASONING: z.string().default('gemini-2.5-pro'),
  DAILY_COST_CAP_USD: z.coerce.number().nonnegative().default(5.0),
  DEFAULT_TASK_COST_CAP_USD: z.coerce.number().nonnegative().default(0.5),
  MAX_CONCURRENT_EXECUTIONS: z.coerce.number().int().positive().default(3),
  ENABLE_DOCKER_SANDBOX: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  DB_DIALECT: z.enum(['sqlite', 'postgres']).default('sqlite'),
  SQLITE_PATH: z.string().default('data/workforce.db'),
  DATABASE_URL: z.string().default('postgresql://workforce:workforce@localhost:5432/ai_workforce'),
  API_HOST: z.string().default('0.0.0.0'),
  API_PORT: z.coerce.number().int().positive().default(4000),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  HMAC_WEBHOOK_SECRET: z.string().default('change-me-in-production'),
  LANGFUSE_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  LANGFUSE_BASE_URL: z.string().default('http://localhost:3000'),
  LANGFUSE_PUBLIC_KEY: z.string().optional().default(''),
  LANGFUSE_SECRET_KEY: z.string().optional().default(''),
});

export type AppConfig = z.infer<typeof EnvSchema> & {
  resolvedRoot: string;
  resolvedSqlitePath: string;
  resolvedArtifactsDir: string;
};

function resolveDefaultRoot(startDir: string): string {
  let current = path.resolve(startDir);
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(current, 'config', 'policies', 'default.json'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(startDir);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.parse(env);
  const resolvedRoot = parsed.WORKFORCE_ROOT
    ? path.resolve(parsed.WORKFORCE_ROOT)
    : resolveDefaultRoot(process.cwd());
  return {
    ...parsed,
    resolvedRoot,
    resolvedSqlitePath: path.isAbsolute(parsed.SQLITE_PATH)
      ? parsed.SQLITE_PATH
      : path.resolve(resolvedRoot, parsed.SQLITE_PATH),
    resolvedArtifactsDir: path.isAbsolute(parsed.ARTIFACTS_DIR)
      ? parsed.ARTIFACTS_DIR
      : path.resolve(resolvedRoot, parsed.ARTIFACTS_DIR),
  };
}
