import {
  type LLMCompletionRequest,
  type LLMCompletionResponse,
  type ModelProfile,
} from '@ai-workforce/shared';

export interface ProviderHealth {
  ok: boolean;
  provider: string;
  details?: string;
}

export interface LLMProvider {
  readonly name: 'ollama' | 'gemini' | 'mock';
  complete(request: LLMCompletionRequest, modelId: string): Promise<LLMCompletionResponse>;
  healthCheck(): Promise<ProviderHealth>;
}

export interface EmbeddingProvider {
  embed(text: string): Promise<number[]>;
}

export interface ModelProfileConfig {
  provider: 'ollama' | 'gemini';
  modelEnvKey?: string;
  defaultModel: string;
  fallbackProfile?: ModelProfile;
  costPer1kInputUsd: number;
  costPer1kOutputUsd: number;
}

export interface RoutingTable {
  version: string;
  defaultProvider: 'ollama' | 'gemini' | 'mock';
  profiles: Record<ModelProfile, ModelProfileConfig>;
}
