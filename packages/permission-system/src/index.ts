import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type AgentManifest,
  type ApprovalRequest,
  ApprovalRequiredError,
  type GlobalPolicy,
  NotFoundError,
  PermissionDeniedError,
  type RiskLevel,
  generateId,
} from '@ai-workforce/shared';
import { type AuditStore, openSqliteDb } from '@ai-workforce/audit-log';

export interface ToolAuthRequest {
  agent: AgentManifest;
  toolName: string;
  riskLevel: RiskLevel;
  args: Record<string, unknown>;
  taskId: string;
  directiveId?: string;
  traceId: string;
  preApprovedApprovalId?: string;
}

export interface ApprovalStore {
  create(input: Omit<ApprovalRequest, 'id' | 'status' | 'decidedBy' | 'decisionNote' | 'createdAt' | 'decidedAt'>): ApprovalRequest;
  get(id: string): ApprovalRequest;
  list(status?: ApprovalRequest['status']): ApprovalRequest[];
  decide(id: string, decision: 'APPROVED' | 'DENIED', decidedBy: string, note?: string): ApprovalRequest;
}

export class SqliteApprovalStore implements ApprovalStore {
  private readonly db: DatabaseSync;

  constructor(sqlitePathOrDb: string | DatabaseSync) {
    this.db = typeof sqlitePathOrDb === 'string' ? openSqliteDb(sqlitePathOrDb) : sqlitePathOrDb;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        action_summary TEXT NOT NULL,
        arguments_json TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        status TEXT NOT NULL,
        decided_by TEXT,
        decision_note TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
    `);
  }

  create(input: Omit<ApprovalRequest, 'id' | 'status' | 'decidedBy' | 'decisionNote' | 'createdAt' | 'decidedAt'>): ApprovalRequest {
    const req: ApprovalRequest = {
      id: generateId('apr'),
      ...input,
      status: 'PENDING',
      decidedBy: null,
      decisionNote: null,
      createdAt: new Date().toISOString(),
      decidedAt: null,
    };

    this.db
      .prepare(
        `INSERT INTO approvals
         (id, task_id, agent_id, tool_name, action_summary, arguments_json, risk_level, status, decided_by, decision_note, created_at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        req.id,
        req.taskId,
        req.agentId,
        req.toolName,
        req.actionSummary,
        req.argumentsJson,
        req.riskLevel,
        req.status,
        req.decidedBy,
        req.decisionNote,
        req.createdAt,
        req.decidedAt,
      );

    return req;
  }

  get(id: string): ApprovalRequest {
    const row = this.db.prepare(`SELECT * FROM approvals WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError('ApprovalRequest', id);
    return this.mapRow(row);
  }

  list(status?: ApprovalRequest['status']): ApprovalRequest[] {
    const rows = status
      ? (this.db.prepare(`SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC`).all(status) as Array<Record<string, unknown>>)
      : (this.db.prepare(`SELECT * FROM approvals ORDER BY created_at DESC`).all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapRow(r));
  }

  decide(id: string, decision: 'APPROVED' | 'DENIED', decidedBy: string, note?: string): ApprovalRequest {
    const existing = this.get(id);
    if (existing.status !== 'PENDING') {
      return existing;
    }
    const decidedAt = new Date().toISOString();
    this.db
      .prepare(`UPDATE approvals SET status = ?, decided_by = ?, decision_note = ?, decided_at = ? WHERE id = ?`)
      .run(decision, decidedBy, note ?? null, decidedAt, id);
    return this.get(id);
  }

  private mapRow(row: Record<string, unknown>): ApprovalRequest {
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      agentId: String(row.agent_id),
      toolName: String(row.tool_name),
      actionSummary: String(row.action_summary),
      argumentsJson: String(row.arguments_json),
      riskLevel: row.risk_level as RiskLevel,
      status: row.status as ApprovalRequest['status'],
      decidedBy: row.decided_by ? String(row.decided_by) : null,
      decisionNote: row.decision_note ? String(row.decision_note) : null,
      createdAt: String(row.created_at),
      decidedAt: row.decided_at ? String(row.decided_at) : null,
    };
  }
}

const SHELL_METACHAR_REGEX = /[;&|`$<>()\n\r]/;

function toPosixRelative(workspaceRoot: string, targetPath: string): string {
  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(resolvedRoot, targetPath);

  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new PermissionDeniedError(`Path escapes workspace sandbox: ${targetPath}`, {
      targetPath,
    });
  }
  return rel.split(path.sep).join('/');
}

function globToRegex(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/').replace(/^\/+/, '');
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::DOUBLE_STAR::/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function matchesAnyGlob(relPosix: string, patterns: string[]): boolean {
  return patterns.some((pattern) => globToRegex(pattern).test(relPosix));
}

export class PermissionEvaluator {
  constructor(
    private readonly workspaceRoot: string,
    private readonly globalPolicy: GlobalPolicy,
    private readonly approvalStore: ApprovalStore,
    private readonly auditStore?: AuditStore,
    private readonly autoApproveForCliCallback?: (req: ApprovalRequest) => Promise<boolean>,
  ) {}

  async authorize(req: ToolAuthRequest): Promise<void> {
    const deny = async (reason: string, details?: Record<string, unknown>): Promise<never> => {
      await this.auditStore?.record({
        traceId: req.traceId,
        directiveId: req.directiveId ?? null,
        taskId: req.taskId,
        agentId: req.agent.id,
        actorType: 'AI_AGENT',
        action: `permission.deny:${req.toolName}`,
        status: 'DENIED',
        details: { reason, ...details },
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      });
      throw new PermissionDeniedError(reason, details);
    };

    if (!req.agent.enabled) {
      await deny(`Agent '${req.agent.id}' is disabled`);
    }

    if (!req.agent.allowedTools.includes(req.toolName)) {
      await deny(`Agent '${req.agent.id}' is not allowed to invoke tool '${req.toolName}'`, {
        allowedTools: req.agent.allowedTools,
      });
    }

    // Resource scope checks (ABAC)
    if (req.toolName === 'fs.read' || req.toolName === 'fs.list') {
      const target = String(req.args.path ?? '.');
      this.validatePathScope(target, req.agent.permissionScope.fsReadPaths, 'read');
    } else if (req.toolName === 'fs.write') {
      const target = String(req.args.path ?? '');
      if (!target) await deny('fs.write requires non-empty path');
      this.validatePathScope(target, req.agent.permissionScope.fsWritePaths, 'write');
    } else if (req.toolName === 'shell.run_allowlisted') {
      const cmd = String(req.args.command ?? '').trim();
      this.validateShellCommand(cmd, req.agent.permissionScope.allowedCommands);
    } else if (req.toolName === 'web.fetch_allowlisted') {
      const rawUrl = String(req.args.url ?? '');
      this.validateNetworkUrl(rawUrl, req.agent.permissionScope.networkDomains);
    }

    // HITL Approval check
    const needsHumanApproval =
      req.riskLevel === 'HIGH' ||
      req.riskLevel === 'CRITICAL' ||
      req.agent.permissionScope.requiresHumanApprovalFor.includes(req.toolName);

    if (needsHumanApproval) {
      if (req.preApprovedApprovalId) {
        const existing = this.approvalStore.get(req.preApprovedApprovalId);
        if (existing.status === 'APPROVED') return;
        await deny(`Approval '${existing.id}' is ${existing.status}`);
      }

      const approval = this.approvalStore.create({
        taskId: req.taskId,
        agentId: req.agent.id,
        toolName: req.toolName,
        actionSummary: `${req.agent.name} requested ${req.toolName}`,
        argumentsJson: JSON.stringify(req.args),
        riskLevel: req.riskLevel,
      });

      if (this.autoApproveForCliCallback) {
        const approved = await this.autoApproveForCliCallback(approval);
        this.approvalStore.decide(approval.id, approved ? 'APPROVED' : 'DENIED', 'human-orchestrator');
        if (approved) return;
        await deny(`Human Orchestrator denied tool '${req.toolName}'`, { approvalId: approval.id });
      }

      await this.auditStore?.record({
        traceId: req.traceId,
        directiveId: req.directiveId ?? null,
        taskId: req.taskId,
        agentId: req.agent.id,
        actorType: 'SYSTEM',
        action: `approval.pending:${req.toolName}`,
        status: 'PENDING',
        details: { approvalId: approval.id },
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      });

      throw new ApprovalRequiredError(
        approval.id,
        `Human Orchestrator approval required for '${req.toolName}' (${approval.id})`,
        { approvalId: approval.id, toolName: req.toolName },
      );
    }
  }

  validatePathScope(targetPath: string, allowedPatterns: string[], mode: 'read' | 'write'): string {
    const relPosix = toPosixRelative(this.workspaceRoot, targetPath);

    if (matchesAnyGlob(relPosix, this.globalPolicy.blockedPathPatterns)) {
      throw new PermissionDeniedError(`Access to globally blocked path denied: ${relPosix}`, {
        relPosix,
        mode,
      });
    }

    if (relPosix === '' && mode === 'read' && allowedPatterns.length > 0) {
      return path.resolve(this.workspaceRoot);
    }

    if (allowedPatterns.length === 0 || !matchesAnyGlob(relPosix, allowedPatterns)) {
      throw new PermissionDeniedError(
        `Agent lacks ${mode} permission for path '${relPosix}'`,
        { relPosix, allowedPatterns, mode },
      );
    }

    return path.resolve(this.workspaceRoot, relPosix);
  }

  validateShellCommand(command: string, agentAllowedCommands: string[]): void {
    if (!command || SHELL_METACHAR_REGEX.test(command)) {
      throw new PermissionDeniedError(`Blocked shell metacharacters or empty command: '${command}'`);
    }
    if (!this.globalPolicy.allowlistedShellCommands.includes(command)) {
      throw new PermissionDeniedError(`Command '${command}' is not in global allowlist`);
    }
    if (!agentAllowedCommands.includes(command)) {
      throw new PermissionDeniedError(`Command '${command}' is not allowed for this agent`);
    }
  }

  validateNetworkUrl(rawUrl: string, allowedDomains: string[]): void {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new PermissionDeniedError(`Invalid URL: '${rawUrl}'`);
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new PermissionDeniedError(`Disallowed URL protocol: ${parsed.protocol}`);
    }

    const host = parsed.hostname.toLowerCase();
    if (
      this.globalPolicy.blockedNetworkHosts.includes(host) ||
      /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      throw new PermissionDeniedError(`SSRF protection blocked host: ${host}`);
    }

    if (!allowedDomains.some((d) => host === d.toLowerCase() || host.endsWith(`.${d.toLowerCase()}`))) {
      throw new PermissionDeniedError(`Domain '${host}' is not in agent network allowlist`, {
        host,
        allowedDomains,
      });
    }
  }
}
