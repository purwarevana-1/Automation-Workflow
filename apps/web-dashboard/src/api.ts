import type { AgentSummary, ApprovalItem, AuditDigest, AuditItem, TaskItem } from './types';

const BASE = '';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: res.statusText }));
    throw new Error((err as { message?: string }).message ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  getAgents: () => request<AgentSummary[]>('/api/agents'),
  toggleAgent: (id: string, enabled: boolean) =>
    request(`/api/agents/${id}/status`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
  getTasks: () => request<TaskItem[]>('/api/tasks'),
  submitDirective: (payload: {
    title: string;
    description: string;
    singleAgentId?: string;
    maxCostUsd?: number;
  }) => request('/api/directives', { method: 'POST', body: JSON.stringify(payload) }),
  getApprovals: () => request<ApprovalItem[]>('/api/approvals?status=PENDING'),
  decideApproval: (id: string, decision: 'APPROVED' | 'DENIED', note?: string) =>
    request(`/api/approvals/${id}/decide`, { method: 'POST', body: JSON.stringify({ decision, note }) }),
  getAudit: () => request<AuditItem[]>('/api/audit?limit=40'),
  getDigest: () => request<AuditDigest>('/api/audit/digest'),
};
