export interface AgentSummary {
  id: string;
  name: string;
  role: string;
  version: string;
  enabled: boolean;
  status: string;
  objective: string;
  primaryProfile: string;
  allowedTools: string[];
}

export interface TaskItem {
  id: string;
  parentTaskId: string | null;
  rootDirectiveId: string;
  key: string;
  title: string;
  description: string;
  assignedAgentId: string | null;
  priority: string;
  dependencies: string[];
  status: string;
  reviewCycleCount: number;
  outputSummary: string | null;
  reviewFeedback: string | null;
  errorMessage: string | null;
  createdAt: string;
}

export interface ApprovalItem {
  id: string;
  taskId: string;
  agentId: string;
  toolName: string;
  actionSummary: string;
  argumentsJson: string;
  riskLevel: string;
  status: 'PENDING' | 'APPROVED' | 'DENIED';
  createdAt: string;
}

export interface AuditItem {
  id: string;
  timestamp: string;
  agentId: string | null;
  actorType: string;
  action: string;
  status: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface AuditDigest {
  totalEvents: number;
  deniedCount: number;
  errorCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
}
