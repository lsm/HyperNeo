import type { ModelInfo } from '@hyperneo/shared';
import type {
  ListRemoteModelsOptions,
  ModelTier,
  Provider,
  ProviderAuthStatusInfo,
  ProviderCapabilities,
  ProviderCredentials,
  ProviderSdkConfig,
  ProviderSessionConfig,
} from '@hyperneo/shared/provider';
import { applyRecordedFailureToAuthStatus } from './provider-failure-store.js';
import { ApiKeyProvider } from './shared/api-key-provider.ts';
import { buildModelListUrl, fetchRemoteModelList } from './shared/model-list.js';
import {
  mergeDiscoveredModels,
  ProviderDiscoveryCache,
  providerDiscoveryFingerprint,
} from './shared/discovery-cache.js';
import { PROVIDER_REQUEST_TIMEOUT_MS } from './shared/request-timeout.ts';

export class MinimaxProvider extends ApiKeyProvider implements Provider {
  readonly id = 'minimax';
  readonly displayName = 'MiniMax';
  protected readonly missingKeyMessage = 'Set MINIMAX_API_KEY to enable MiniMax models.';

  readonly capabilities: ProviderCapabilities = {
    streaming: true,
    extendedThinking: false,
    thinkingModes: 'off',
    maxContextWindow: 200000,
    functionCalling: true,
    vision: true,
  };

  static readonly BASE_URL = 'https://api.minimax.io/anthropic';
  static readonly MODEL_LIST_BASE_URL = 'https://api.minimax.io/v1';

  static readonly MODELS: ModelInfo[] = [
    {
      id: 'MiniMax-M2.5',
      name: 'MiniMax-M2.5',
      alias: 'minimax',
      family: 'minimax',
      provider: 'minimax',
      contextWindow: 200000,
      description: 'MiniMax-M2.5 · Flagship Coding Model',
      releaseDate: '2026-01-01',
      available: true,
    },
    {
      id: 'MiniMax-M2.5-highspeed',
      name: 'MiniMax-M2.5-highspeed',
      alias: 'minimax-fast',
      family: 'minimax',
      provider: 'minimax',
      contextWindow: 200000,
      description: 'MiniMax-M2.5-highspeed · Fast Coding Model',
      releaseDate: '2026-01-01',
      available: true,
    },
    {
      id: 'MiniMax-M2.7',
      name: 'MiniMax-M2.7',
      alias: 'minimax-m27',
      family: 'minimax',
      provider: 'minimax',
      contextWindow: 200000,
      description: 'MiniMax-M2.7 · Flagship Coding Model',
      releaseDate: '2026-03-01',
      available: true,
    },
    {
      id: 'MiniMax-M2.7-highspeed',
      name: 'MiniMax-M2.7-highspeed',
      alias: 'minimax-m27-fast',
      family: 'minimax',
      provider: 'minimax',
      contextWindow: 200000,
      description: 'MiniMax-M2.7-highspeed · Fast Coding Model',
      releaseDate: '2026-03-01',
      available: true,
    },
  ];

  private readonly discoveryCache = new ProviderDiscoveryCache();

  setCredentials(credentials: ProviderCredentials): void {
    super.setCredentials(credentials);
    this.credentialsChanged();
  }

  clearModelCache(): void {
    this.discoveryCache.clear();
  }

  protected envApiKey(): string | undefined {
    return this.env.MINIMAX_API_KEY;
  }

  async getAuthStatus(): Promise<ProviderAuthStatusInfo> {
    const apiKey = this.getApiKey();
    return applyRecordedFailureToAuthStatus(this.id, {
      isAuthenticated: !!apiKey,
      method: 'api_key',
      error: apiKey ? undefined : this.missingKeyMessage,
    });
  }

  async getModels(): Promise<ModelInfo[]> {
    const apiKey = this.getApiKey();
    if (!apiKey) return [];
    await this.verifyCredentials({
      baseUrl: MinimaxProvider.BASE_URL,
      apiKey,
      model: 'MiniMax-M2.7',
    });
    try {
      const discovered = await this.listRemoteModels();
      return mergeDiscoveredModels(MinimaxProvider.MODELS, discovered);
    } catch {
      return MinimaxProvider.MODELS;
    }
  }

  private discoveryFingerprint(): string {
    return providerDiscoveryFingerprint({
      baseUrl: MinimaxProvider.MODEL_LIST_BASE_URL,
      credentialKey: this.getApiKey(),
    });
  }

  async listRemoteModels(options: ListRemoteModelsOptions = {}): Promise<ModelInfo[]> {
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error('MiniMax API key not configured');
    const cacheable = options.baseUrl === undefined;
    const fingerprint = this.discoveryFingerprint();
    if (!options.force && cacheable) {
      const cached = this.discoveryCache.get(fingerprint);
      if (cached) return cached;
    }
    const configuredBaseUrl = options.baseUrl?.trim().replace(/\/+$/, '');
    const baseUrl =
      configuredBaseUrl?.toLowerCase() === MinimaxProvider.BASE_URL.toLowerCase()
        ? MinimaxProvider.MODEL_LIST_BASE_URL
        : (configuredBaseUrl ?? MinimaxProvider.MODEL_LIST_BASE_URL);
    const models = await fetchRemoteModelList({
      url: buildModelListUrl(baseUrl, 'openai-chat'),
      headers: { Authorization: `Bearer ${apiKey}` },
      fetchImpl: this.fetchImpl,
    });
    const discovered = models
      .filter((model) => this.ownsModel(model.id))
      .map((model) => this.toRemoteModelInfo(model));
    if (cacheable) {
      this.discoveryCache.set(fingerprint, discovered);
    }
    return discovered;
  }

  ownsModel(modelId: string): boolean {
    return modelId.toLowerCase().startsWith('minimax-');
  }

  getModelForTier(_tier: ModelTier): string | undefined {
    return 'MiniMax-M2.7';
  }

  buildSdkConfig(modelId: string, sessionConfig?: ProviderSessionConfig): ProviderSdkConfig {
    const apiKey = sessionConfig?.apiKey || this.getApiKey();
    if (!apiKey) {
      throw new Error('MiniMax API key not configured');
    }

    const baseUrl = sessionConfig?.baseUrl || MinimaxProvider.BASE_URL;
    const routingModelId = this.ownsModel(modelId) ? modelId : 'MiniMax-M2.7';

    const envVars: Record<string, string> = {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: apiKey,
      ANTHROPIC_API_KEY: '',
      API_TIMEOUT_MS: PROVIDER_REQUEST_TIMEOUT_MS,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: routingModelId,
      ANTHROPIC_DEFAULT_SONNET_MODEL: routingModelId,
      ANTHROPIC_DEFAULT_OPUS_MODEL: routingModelId,
    };

    return {
      envVars,
      isAnthropicCompatible: true,
      apiVersion: 'v1',
    };
  }

  translateModelIdForSdk(_modelId: string): string {
    return 'default';
  }

  getTitleGenerationModel(): string {
    return 'MiniMax-M2.7';
  }

  private toRemoteModelInfo(model: { id: string; name?: string }): ModelInfo {
    const staticModel = MinimaxProvider.MODELS.find((candidate) => candidate.id === model.id);
    if (staticModel) return staticModel;
    return {
      id: model.id,
      name: model.name ?? model.id,
      alias: model.id,
      family: 'minimax',
      provider: this.id,
      contextWindow: this.capabilities.maxContextWindow,
      description: `${model.name ?? model.id} via MiniMax`,
      releaseDate: '',
      available: true,
    };
  }

  async shutdown(): Promise<void> {}
}
