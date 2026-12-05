import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  type AgentManifest,
  AgentManifestSchema,
  type AgentRuntimeStatus,
  NotFoundError,
  ValidationError,
  createLogger,
} from '@ai-workforce/shared';

export interface RegisteredAgent {
  manifest: AgentManifest;
  status: AgentRuntimeStatus;
  consecutiveErrors: number;
  activeTaskId: string | null;
  registeredAt: string;
}

export interface AgentCapabilitySummary {
  id: string;
  name: string;
  role: AgentManifest['role'];
  objective: string;
  enabled: boolean;
  status: AgentRuntimeStatus;
  allowedTools: string[];
}

export class AgentRegistry {
  private readonly agents = new Map<string, RegisteredAgent>();
  private readonly logger = createLogger('agent-registry');

  constructor(private readonly knownTools?: Set<string>) {}

  register(rawManifest: unknown): RegisteredAgent {
    const parsed = AgentManifestSchema.safeParse(rawManifest);
    if (!parsed.success) {
      throw new ValidationError('Invalid agent manifest', {
        issues: parsed.error.issues,
      });
    }
    const manifest = parsed.data;

    if (this.knownTools && this.knownTools.size > 0) {
      const unknown = manifest.allowedTools.filter((t) => !this.knownTools!.has(t));
      if (unknown.length > 0) {
        throw new ValidationError(`Agent '${manifest.id}' references unregistered tools: ${unknown.join(', ')}`, {
          agentId: manifest.id,
          unknownTools: unknown,
        });
      }
    }

    const record: RegisteredAgent = {
      manifest,
      status: manifest.enabled ? 'IDLE' : 'SUSPENDED',
      consecutiveErrors: 0,
      activeTaskId: null,
      registeredAt: new Date().toISOString(),
    };
    this.agents.set(manifest.id, record);
    this.logger.info({ agentId: manifest.id, role: manifest.role, status: record.status }, 'Agent registered');
    return record;
  }

  loadFromDirectory(dirPath: string): RegisteredAgent[] {
    if (!fs.existsSync(dirPath)) {
      throw new ValidationError(`Agents config directory does not exist: ${dirPath}`);
    }
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const loaded: RegisteredAgent[] = [];

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/\.(ya?ml|json)$/i.test(entry.name)) continue;
      const fullPath = path.join(dirPath, entry.name);
      const rawText = fs.readFileSync(fullPath, 'utf8');
      const data = entry.name.endsWith('.json') ? JSON.parse(rawText) : parseYaml(rawText);
      loaded.push(this.register(data));
    }

    return loaded;
  }

  get(agentId: string): RegisteredAgent {
    const found = this.agents.get(agentId);
    if (!found) {
      throw new NotFoundError('Agent', agentId);
    }
    return found;
  }

  list(includeDisabled = true): RegisteredAgent[] {
    const all = Array.from(this.agents.values());
    return includeDisabled ? all : all.filter((a) => a.manifest.enabled && a.status !== 'SUSPENDED' && a.status !== 'RETIRED');
  }

  listCapabilities(): AgentCapabilitySummary[] {
    return this.list(false).map((a) => ({
      id: a.manifest.id,
      name: a.manifest.name,
      role: a.manifest.role,
      objective: a.manifest.objective,
      enabled: a.manifest.enabled,
      status: a.status,
      allowedTools: a.manifest.allowedTools,
    }));
  }

  setStatus(agentId: string, status: AgentRuntimeStatus, activeTaskId: string | null = null): RegisteredAgent {
    const agent = this.get(agentId);
    agent.status = status;
    agent.activeTaskId = activeTaskId;
    if (status === 'IDLE') {
      agent.consecutiveErrors = 0;
    }
    return agent;
  }

  setEnabled(agentId: string, enabled: boolean): RegisteredAgent {
    const agent = this.get(agentId);
    agent.manifest = { ...agent.manifest, enabled };
    agent.status = enabled ? 'IDLE' : 'SUSPENDED';
    return agent;
  }

  recordExecutionError(agentId: string, maxConsecutive = 5): RegisteredAgent {
    const agent = this.get(agentId);
    agent.consecutiveErrors += 1;
    if (agent.consecutiveErrors >= maxConsecutive) {
      agent.status = 'SUSPENDED';
      this.logger.warn({ agentId, errors: agent.consecutiveErrors }, 'Agent auto-suspended due to consecutive errors');
    }
    return agent;
  }

  retire(agentId: string): void {
    const agent = this.get(agentId);
    agent.status = 'RETIRED';
    agent.manifest = { ...agent.manifest, enabled: false };
  }
}
