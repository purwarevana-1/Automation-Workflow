import {
  type LLMCompletionRequest,
  type LLMCompletionResponse,
  type LLMToolCall,
  ProviderError,
  generateId,
} from '@ai-workforce/shared';
import type { EmbeddingProvider, LLMProvider, ProviderHealth } from './interfaces.js';

interface OllamaChatResponse {
  model?: string;
  message?: {
    role: string;
    content?: string;
    tool_calls?: Array<{
      function?: {
        name: string;
        arguments: Record<string, unknown> | string;
      };
    }>;
  };
  prompt_eval_count?: number;
  eval_count?: number;
}

export class OllamaProvider implements LLMProvider, EmbeddingProvider {
  readonly name = 'ollama' as const;

  constructor(
    private readonly baseUrl: string,
    private readonly embeddingModel = 'nomic-embed-text',
    private readonly timeoutMs = 45000,
  ) {}

  async complete(request: LLMCompletionRequest, modelId: string): Promise<LLMCompletionResponse> {
    const start = Date.now();
    const url = `${this.baseUrl.replace(/\/$/, '')}/api/chat`;
    const body = {
      model: modelId,
      stream: false,
      format: request.responseJson ? 'json' : undefined,
      options: {
        temperature: request.temperature ?? 0.2,
        num_predict: request.maxTokens ?? 4096,
      },
      messages: request.messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      tools: request.tools?.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.jsonSchema,
        },
      })),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text();
        throw new ProviderError('ollama', `Ollama HTTP ${response.status}: ${text}`, response.status >= 500);
      }

      const data = (await response.json()) as OllamaChatResponse;
      const rawCalls = data.message?.tool_calls ?? [];
      const toolCalls: LLMToolCall[] = rawCalls
        .filter((tc) => tc.function?.name)
        .map((tc) => {
          const rawArgs = tc.function!.arguments;
          const parsedArgs =
            typeof rawArgs === 'string'
              ? (JSON.parse(rawArgs) as Record<string, unknown>)
              : (rawArgs ?? {});
          return {
            id: generateId('tc'),
            name: tc.function!.name,
            arguments: parsedArgs,
          };
        });

      return {
        content: data.message?.content ?? '',
        toolCalls,
        usage: {
          inputTokens: data.prompt_eval_count ?? 0,
          outputTokens: data.eval_count ?? 0,
          estimatedCostUsd: 0,
        },
        provider: 'ollama',
        modelId: data.model ?? modelId,
        latencyMs: Date.now() - start,
      };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError('ollama', `Ollama request failed: ${(error as Error).message}`, true);
    } finally {
      clearTimeout(timer);
    }
  }

  async embed(text: string): Promise<number[]> {
    const url = `${this.baseUrl.replace(/\/$/, '')}/api/embeddings`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: this.embeddingModel, prompt: text }),
    });
    if (!response.ok) {
      throw new ProviderError('ollama', `Ollama embeddings HTTP ${response.status}`, true);
    }
    const data = (await response.json()) as { embedding?: number[] };
    return data.embedding ?? [];
  }

  async healthCheck(): Promise<ProviderHealth> {
    try {
      const response = await fetch(`${this.baseUrl.replace(/\/$/, '')}/api/tags`);
      return {
        ok: response.ok,
        provider: 'ollama',
        details: response.ok ? 'Ollama daemon reachable' : `HTTP ${response.status}`,
      };
    } catch (error) {
      return {
        ok: false,
        provider: 'ollama',
        details: (error as Error).message,
      };
    }
  }
}
