import { z } from 'zod';

export const AgentRoleSchema = z.enum([
  'ai-manager',
  'ai-researcher',
  'ai-developer',
  'ai-designer',
  'ai-administrator',
  'ai-qa-engineer',
  'ai-secretary',
]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const AgentRuntimeStatusSchema = z.enum([
  'DRAFT',
  'REGISTERED',
  'IDLE',
  'ASSIGNED',
  'EXECUTING',
  'AWAITING_APPROVAL',
  'SUSPENDED',
  'RETIRED',
]);
export type AgentRuntimeStatus = z.infer<typeof AgentRuntimeStatusSchema>;

export const ModelProfileSchema = z.enum([
  'local-fast',
  'local-coder',
  'cloud-balanced',
  'cloud-reasoning',
]);
export type ModelProfile = z.infer<typeof ModelProfileSchema>;

export const AgentManifestSchema = z.object({
  id: z.string().min(1).regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  role: AgentRoleSchema,
  version: z.string().min(1),
  enabled: z.boolean().default(true),
  objective: z.string().min(1),
  instructions: z.string().min(1),
  outputContract: z.string().min(1),
  modelPolicy: z.object({
    primaryProfile: ModelProfileSchema,
    fallbackProfile: ModelProfileSchema.optional(),
    temperature: z.number().min(0).max(2).default(0.2),
    maxTokensPerRun: z.number().int().positive().default(4096),
  }),
  allowedTools: z.array(z.string().min(1)).default([]),
  permissionScope: z.object({
    fsReadPaths: z.array(z.string()).default([]),
    fsWritePaths: z.array(z.string()).default([]),
    allowedCommands: z.array(z.string()).default([]),
    networkDomains: z.array(z.string()).default([]),
    maxCostPerTaskUsd: z.number().nonnegative().default(0.5),
    requiresHumanApprovalFor: z.array(z.string()).default([]),
  }),
  memoryScope: z.object({
    readNamespaces: z.array(z.string()).default([]),
    writeNamespaces: z.array(z.string()).default([]),
  }),
  escalationPolicy: z.object({
    maxRetries: z.number().int().nonnegative().default(2),
    maxReviewCycles: z.number().int().positive().default(3),
    escalateTo: z.enum(['ai-manager', 'human-orchestrator']).default('human-orchestrator'),
  }),
});
export type AgentManifest = z.infer<typeof AgentManifestSchema>;

export const TaskStatusSchema = z.enum([
  'CREATED',
  'TRIAGED',
  'QUEUED',
  'IN_PROGRESS',
  'AWAITING_APPROVAL',
  'IN_REVIEW',
  'CHANGES_REQUESTED',
  'ESCALATED_TO_HUMAN',
  'BLOCKED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskPrioritySchema = z.enum(['low', 'medium', 'high', 'critical']);
export type TaskPriority = z.infer<typeof TaskPrioritySchema>;

export interface TaskRecord {
  id: string;
  parentTaskId: string | null;
  rootDirectiveId: string;
  key: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  assignedAgentId: string | null;
  priority: TaskPriority;
  dependencies: string[];
  status: TaskStatus;
  retryCount: number;
  reviewCycleCount: number;
  maxCostUsd: number;
  timeoutMs: number;
  artifacts: string[];
  outputSummary: string | null;
  reviewFeedback: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export const PlannedSubtaskSchema = z.object({
  key: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  assignedAgentId: z.string().min(1),
  dependencies: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(z.string().min(1)).min(1),
  priority: TaskPrioritySchema.default('medium'),
});
export type PlannedSubtask = z.infer<typeof PlannedSubtaskSchema>;

export const TaskPlanSchema = z.object({
  summary: z.string().min(1),
  subtasks: z.array(PlannedSubtaskSchema).min(1),
});
export type TaskPlan = z.infer<typeof TaskPlanSchema>;

export const RiskLevelSchema = z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const ReviewVerdictSchema = z.object({
  verdict: z.enum(['PASS', 'CHANGES_REQUESTED']),
  score: z.number().min(0).max(100),
  findings: z.array(z.string()).default([]),
  summary: z.string().min(1),
});
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export interface ApprovalRequest {
  id: string;
  taskId: string;
  agentId: string;
  toolName: string;
  actionSummary: string;
  argumentsJson: string;
  riskLevel: RiskLevel;
  status: 'PENDING' | 'APPROVED' | 'DENIED';
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface AuditEvent {
  id: string;
  timestamp: string;
  traceId: string;
  directiveId: string | null;
  taskId: string | null;
  agentId: string | null;
  actorType: 'HUMAN_CEO' | 'AI_AGENT' | 'SYSTEM';
  action: string;
  status: 'OK' | 'DENIED' | 'ERROR' | 'PENDING';
  details: Record<string, unknown>;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
}

export interface LLMToolSpec {
  name: string;
  description: string;
  jsonSchema: Record<string, unknown>;
}

export interface LLMToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LLMCompletionRequest {
  modelProfile: ModelProfile;
  messages: LLMMessage[];
  tools?: LLMToolSpec[];
  responseJson?: boolean;
  temperature?: number;
  maxTokens?: number;
  traceId: string;
  directiveId?: string;
  taskId?: string;
  agentId?: string;
}

export interface LLMCompletionResponse {
  content: string;
  toolCalls: LLMToolCall[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
  };
  provider: 'ollama' | 'gemini' | 'mock';
  modelId: string;
  latencyMs: number;
}

export const GlobalPolicySchema = z.object({
  version: z.string(),
  blockedPathPatterns: z.array(z.string()),
  blockedNetworkHosts: z.array(z.string()),
  allowlistedShellCommands: z.array(z.string()),
  limits: z.object({
    maxExecutionSteps: z.number().int().positive(),
    maxReviewCycles: z.number().int().positive(),
    maxToolOutputChars: z.number().int().positive(),
    defaultTaskTimeoutMs: z.number().int().positive(),
    dailyCostCapUsd: z.number().nonnegative(),
  }),
});
export type GlobalPolicy = z.infer<typeof GlobalPolicySchema>;
