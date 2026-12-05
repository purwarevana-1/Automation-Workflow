import {
  BudgetExceededError,
  type LLMCompletionRequest,
  type LLMCompletionResponse,
  type ModelProfile,
  ProviderError,
  createLogger,
} from '@ai-workforce/shared';
import type { AuditStore, LangfuseTelemetryExporter } from '@ai-workforce/audit-log';
import type { LLMProvider, RoutingTable } from './interfaces.js';

export class BudgetGuard {
  private readonly directiveSpend = new Map<string, number>();

  constructor(
    private readonly dailyCapUsd: number,
    private readonly auditStore?: AuditStore,
  ) {}

  async assertWithinBudget(directiveId: string | undefined, taskCostCapUsd: number): Promise<void> {
    if (directiveId) {
      const used = this.directiveSpend.get(directiveId) ?? 0;
      if (used >= taskCostCapUsd && taskCostCapUsd > 0) {
        throw new BudgetExceededError(
          `Directive '${directiveId}' reached cost cap ($${used.toFixed(4)} >= $${taskCostCapUsd.toFixed(4)})`,
          { directiveId, used, taskCostCapUsd },
        );
      }
    }

    if (this.auditStore && this.dailyCapUsd > 0) {
      const dailyUsed = await this.auditStore.getDailyCostUsd();
      if (dailyUsed >= this.dailyCapUsd) {
        throw new BudgetExceededError(
          `Daily AI cost cap reached ($${dailyUsed.toFixed(4)} >= $${this.dailyCapUsd.toFixed(4)})`,
          { dailyUsed, dailyCapUsd: this.dailyCapUsd },
        );
      }
    }
  }

  recordSpend(directiveId: string | undefined, costUsd: number): void {
    if (!directiveId || costUsd <= 0) return;
    this.directiveSpend.set(directiveId, (this.directiveSpend.get(directiveId) ?? 0) + costUsd);
  }

  getDirectiveSpend(directiveId: string): number {
    return Number((this.directiveSpend.get(directiveId) ?? 0).toFixed(6));
  }
}

export class ModelRouter {
  private readonly logger = createLogger('model-router');

  constructor(
    private readonly providers: Partial<Record<'ollama' | 'gemini' | 'mock', LLMProvider>>,
    private readonly routingTable: RoutingTable,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly budgetGuard?: BudgetGuard,
    private readonly telemetry?: LangfuseTelemetryExporter,
  ) {}

  async complete(
    request: LLMCompletionRequest,
    options: { fallbackProfile?: ModelProfile; taskCostCapUsd?: number; forceProvider?: 'ollama' | 'gemini' | 'mock' } = {},
  ): Promise<LLMCompletionResponse> {
    await this.budgetGuard?.assertWithinBudget(request.directiveId, options.taskCostCapUsd ?? 1.0);

    if (options.forceProvider === 'mock' || this.routingTable.defaultProvider === 'mock') {
      const mock = this.providers.mock;
      if (mock) {
        const res = await mock.complete(request, `mock:${request.modelProfile}`);
        await this.emitTelemetry(request, res);
        return res;
      }
    }

    const primaryCfg = this.routingTable.profiles[request.modelProfile];
    const primaryProvider = this.providers[primaryCfg.provider];
    const primaryModel = (primaryCfg.modelEnvKey && this.env[primaryCfg.modelEnvKey]) || primaryCfg.defaultModel;

    try {
      if (!primaryProvider) {
        throw new ProviderError(primaryCfg.provider, `Provider '${primaryCfg.provider}' is not registered`, false);
      }
      const res = await primaryProvider.complete(request, primaryModel);
      res.usage.estimatedCostUsd = this.computeCost(res.usage.inputTokens, res.usage.outputTokens, primaryCfg);
      this.budgetGuard?.recordSpend(request.directiveId, res.usage.estimatedCostUsd);
      await this.emitTelemetry(request, res);
      return res;
    } catch (primaryErr) {
      const fbProfile = options.fallbackProfile ?? primaryCfg.fallbackProfile;
      if (!fbProfile) throw primaryErr;

      const fbCfg = this.routingTable.profiles[fbProfile];
      const fbProvider = this.providers[fbCfg.provider];
      if (!fbProvider) throw primaryErr;

      const fbModel = (fbCfg.modelEnvKey && this.env[fbCfg.modelEnvKey]) || fbCfg.defaultModel;
      this.logger.warn(
        { from: request.modelProfile, to: fbProfile, reason: (primaryErr as Error).message },
        'Primary model failed; escalating to fallback profile',
      );

      const res = await fbProvider.complete({ ...request, modelProfile: fbProfile }, fbModel);
      res.usage.estimatedCostUsd = this.computeCost(res.usage.inputTokens, res.usage.outputTokens, fbCfg);
      this.budgetGuard?.recordSpend(request.directiveId, res.usage.estimatedCostUsd);
      await this.emitTelemetry(request, res);
      return res;
    }
  }

  private computeCost(
    inputTokens: number,
    outputTokens: number,
    cfg: { costPer1kInputUsd: number; costPer1kOutputUsd: number },
  ): number {
    const cost = (inputTokens / 1000) * cfg.costPer1kInputUsd + (outputTokens / 1000) * cfg.costPer1kOutputUsd;
    return Number(cost.toFixed(6));
  }

  private async emitTelemetry(request: LLMCompletionRequest, res: LLMCompletionResponse): Promise<void> {
    await this.telemetry?.emitSpan({
      traceId: request.traceId,
      name: `llm.${request.agentId ?? 'agent'}`,
      agentId: request.agentId,
      modelId: res.modelId,
      inputTokens: res.usage.inputTokens,
      outputTokens: res.usage.outputTokens,
      costUsd: res.usage.estimatedCostUsd,
      latencyMs: res.latencyMs,
      metadata: { provider: res.provider, profile: request.modelProfile, taskId: request.taskId },
    });
  }
}
