import { GoogleGenAI, type Schema } from '@google/genai';
import {
  type LLMCompletionRequest,
  type LLMCompletionResponse,
  type LLMToolCall,
  ProviderError,
  generateId,
} from '@ai-workforce/shared';
import type { LLMProvider, ProviderHealth } from './interfaces.js';

export class GeminiProvider implements LLMProvider {
  readonly name = 'gemini' as const;
  private readonly client: GoogleGenAI | null;

  constructor(private readonly apiKey: string) {
    this.client = apiKey.trim().length > 0 ? new GoogleGenAI({ apiKey }) : null;
  }

  async complete(request: LLMCompletionRequest, modelId: string): Promise<LLMCompletionResponse> {
    if (!this.client) {
      throw new ProviderError('gemini', 'GEMINI_API_KEY is not configured', false);
    }

    const start = Date.now();
    const systemText = request.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');

    const contents = request.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.role === 'tool' ? `[ToolResult:${m.toolName ?? 'tool'}]\n${m.content}` : m.content }],
      }));

    try {
      const response = await this.client.models.generateContent({
        model: modelId,
        contents,
        config: {
          systemInstruction: systemText || undefined,
          temperature: request.temperature ?? 0.2,
          maxOutputTokens: request.maxTokens ?? 4096,
          responseMimeType: request.responseJson ? 'application/json' : undefined,
          tools:
            request.tools && request.tools.length > 0
              ? [
                  {
                    functionDeclarations: request.tools.map((t) => ({
                      name: t.name,
                      description: t.description,
                      parameters: t.jsonSchema as unknown as Schema,
                    })),
                  },
                ]
              : undefined,
        },
      });

      const functionCalls = response.functionCalls ?? [];
      const toolCalls: LLMToolCall[] = functionCalls.map((fc) => ({
        id: generateId('tc'),
        name: fc.name ?? 'unknown',
        arguments: (fc.args ?? {}) as Record<string, unknown>,
      }));

      const inputTokens = response.usageMetadata?.promptTokenCount ?? 0;
      const outputTokens = response.usageMetadata?.candidatesTokenCount ?? 0;

      return {
        content: response.text ?? '',
        toolCalls,
        usage: {
          inputTokens,
          outputTokens,
          estimatedCostUsd: 0, // Calculated accurately by ModelRouter pricing table
        },
        provider: 'gemini',
        modelId,
        latencyMs: Date.now() - start,
      };
    } catch (error) {
      throw new ProviderError('gemini', `Gemini API error: ${(error as Error).message}`, true);
    }
  }

  async healthCheck(): Promise<ProviderHealth> {
    if (!this.client) {
      return { ok: false, provider: 'gemini', details: 'GEMINI_API_KEY not configured' };
    }
    return { ok: true, provider: 'gemini', details: 'Gemini client initialized' };
  }
}
