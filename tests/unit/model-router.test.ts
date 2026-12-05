import { describe, expect, it } from 'vitest';
import { BudgetExceededError, ProviderError } from '@ai-workforce/shared';
import {
  BudgetGuard,
  type LLMProvider,
  ModelRouter,
  type RoutingTable,
} from '@ai-workforce/ai-provider';

const routingTable: RoutingTable = {
  version: '1.0.0',
  defaultProvider: 'ollama',
  profiles: {
    'local-fast': {
      provider: 'ollama',
      defaultModel: 'llama3.1:8b',
      fallbackProfile: 'cloud-balanced',
      costPer1kInputUsd: 0,
      costPer1kOutputUsd: 0,
    },
    'local-coder': {
      provider: 'ollama',
      defaultModel: 'qwen2.5-coder:7b',
      fallbackProfile: 'cloud-reasoning',
      costPer1kInputUsd: 0,
      costPer1kOutputUsd: 0,
    },
    'cloud-balanced': {
      provider: 'gemini',
      defaultModel: 'gemini-2.5-flash',
      costPer1kInputUsd: 0.001,
      costPer1kOutputUsd: 0.002,
    },
    'cloud-reasoning': {
      provider: 'gemini',
      defaultModel: 'gemini-2.5-pro',
      costPer1kInputUsd: 0.01,
      costPer1kOutputUsd: 0.02,
    },
  },
};

describe('ModelRouter & BudgetGuard', () => {
  it('falls back from failed local Ollama provider to cloud Gemini provider and tracks cost', async () => {
    const failingOllama: LLMProvider = {
      name: 'ollama',
      complete: async () => {
        throw new ProviderError('ollama', 'Connection refused', true);
      },
      healthCheck: async () => ({ ok: false, provider: 'ollama' }),
    };

    const cloudGemini: LLMProvider = {
      name: 'gemini',
      complete: async (_req, modelId) => ({
        content: 'Escalated response',
        toolCalls: [],
        usage: { inputTokens: 1000, outputTokens: 500, estimatedCostUsd: 0 },
        provider: 'gemini',
        modelId,
        latencyMs: 25,
      }),
      healthCheck: async () => ({ ok: true, provider: 'gemini' }),
    };

    const budgetGuard = new BudgetGuard(5.0);
    const router = new ModelRouter({ ollama: failingOllama, gemini: cloudGemini }, routingTable, {}, budgetGuard);

    const res = await router.complete(
      {
        modelProfile: 'local-fast',
        messages: [{ role: 'user', content: 'Plan sprint' }],
        traceId: 'trc_1',
        directiveId: 'dir_1',
      },
      { taskCostCapUsd: 0.001 },
    );

    expect(res.provider).toBe('gemini');
    expect(res.usage.estimatedCostUsd).toBe(0.002);

    // Next call exceeds directive cap (0.002 >= 0.001)
    await expect(
      router.complete(
        {
          modelProfile: 'local-fast',
          messages: [{ role: 'user', content: 'Another call' }],
          traceId: 'trc_2',
          directiveId: 'dir_1',
        },
        { taskCostCapUsd: 0.001 },
      ),
    ).rejects.toBeInstanceOf(BudgetExceededError);
  });
});
