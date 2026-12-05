import {
  type LLMCompletionRequest,
  type LLMCompletionResponse,
  generateId,
} from '@ai-workforce/shared';
import type { EmbeddingProvider, LLMProvider, ProviderHealth } from './interfaces.js';

export type MockResponder = (
  request: LLMCompletionRequest,
  callIndex: number,
) => Partial<LLMCompletionResponse> | Promise<Partial<LLMCompletionResponse>>;

export class MockProvider implements LLMProvider, EmbeddingProvider {
  readonly name = 'mock' as const;
  private callIndex = 0;
  private readonly handlers: MockResponder[] = [];

  constructor(defaultHandler?: MockResponder) {
    if (defaultHandler) {
      this.handlers.push(defaultHandler);
    }
  }

  enqueue(handler: MockResponder): void {
    this.handlers.push(handler);
  }

  setDefaultHandler(handler: MockResponder): void {
    this.handlers.length = 0;
    this.handlers.push(handler);
  }

  async complete(request: LLMCompletionRequest, modelId: string): Promise<LLMCompletionResponse> {
    const idx = this.callIndex++;
    const handler = this.handlers.length > 1 ? this.handlers.shift()! : this.handlers[0];
    const partial = handler ? await handler(request, idx) : this.defaultResponse(request);

    const inputTokens =
      partial.usage?.inputTokens ??
      Math.max(10, Math.ceil(request.messages.reduce((s, m) => s + m.content.length, 0) / 4));
    const outputTokens =
      partial.usage?.outputTokens ?? Math.max(8, Math.ceil((partial.content ?? '').length / 4));

    return {
      content: partial.content ?? '',
      toolCalls: partial.toolCalls ?? [],
      usage: {
        inputTokens,
        outputTokens,
        estimatedCostUsd: partial.usage?.estimatedCostUsd ?? 0,
      },
      provider: 'mock',
      modelId: partial.modelId ?? modelId,
      latencyMs: partial.latencyMs ?? 5,
    };
  }

  private defaultResponse(request: LLMCompletionRequest): Partial<LLMCompletionResponse> {
    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    if (request.agentId === 'ai-manager') {
      return {
        content: JSON.stringify({
          summary: `Execution plan for: ${lastUser.slice(0, 80)}`,
          subtasks: [
            {
              key: 'research',
              title: 'Gather background context',
              description: `Research technical context for: ${lastUser}`,
              assignedAgentId: 'ai-researcher',
              dependencies: [],
              acceptanceCriteria: ['Produces cited summary in artifacts/research/'],
              priority: 'medium',
            },
            {
              key: 'implement',
              title: 'Produce deliverable',
              description: `Implement solution for: ${lastUser}`,
              assignedAgentId: 'ai-developer',
              dependencies: ['research'],
              acceptanceCriteria: ['Deliverable written and verified'],
              priority: 'high',
            },
          ],
        }),
      };
    }

    if (request.agentId === 'ai-qa-engineer') {
      return {
        content: JSON.stringify({
          verdict: 'PASS',
          score: 92,
          findings: [],
          summary: 'All acceptance criteria verified by mock QA evaluator.',
        }),
      };
    }

    return {
      content: `[Mock:${request.agentId ?? 'agent'}] Completed task step (${generateId('res')}).`,
    };
  }

  async embed(text: string): Promise<number[]> {
    // Deterministic 16-dim unit-normalized bag-of-chars embedding for local tests
    const vec = new Array<number>(16).fill(0);
    for (let i = 0; i < text.length; i++) {
      vec[i % 16] = (vec[i % 16] ?? 0) + text.charCodeAt(i);
    }
    const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0)) || 1;
    return vec.map((v) => v / norm);
  }

  async healthCheck(): Promise<ProviderHealth> {
    return { ok: true, provider: 'mock', details: 'In-memory mock provider ready' };
  }
}
