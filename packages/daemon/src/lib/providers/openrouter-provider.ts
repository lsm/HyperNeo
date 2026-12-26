import type {
  ListRemoteModelsOptions,
  Provider,
  ProviderAuthStatusInfo,
  ProviderCapabilities,
  ProviderSdkConfig,
  ProviderSessionConfig,
  ModelTier,
  ProviderUsageResult,
} from '@hyperneo/shared/provider';
import type { ModelInfo } from '@hyperneo/shared';
import { ApiKeyProvider } from './shared/api-key-provider.ts';
import { openrouterBalances, openrouterUsageWindows } from './openrouter-usage.ts';
import { anthropicSdkConfig, singleModelEnv } from './shared/sdk-config.js';
import { staticModels } from './static-models.ts';

interface OpenRouterModel {
  id: string;
  name?: string;
  description?: string;
  context_length?: number;
  created?: number;
  top_provider?: {
    context_length?: number;
  };
}

interface OpenRouterModelsResponse {
  data?: OpenRouterModel[];
}

class OpenRouterModelAuthError extends Error {}

const SYSTEM_MODEL_PREFIXES = ['~', 'openrouter/'] as const;
const MODEL_FAMILIES = ['opus', 'sonnet', 'haiku', 'gpt', 'gemini', 'glm', 'minimax'];
const KEY_SHAPE_MESSAGE =
  'OPENROUTER_API_KEY does not look like an OpenRouter key (expected sk-or-...).';

function isProbablyOpenRouterKey(apiKey: string): boolean {
  return apiKey.trim().startsWith('sk-or-');
}

function providerModelAlias(modelId: string): string {
  if (modelId === 'openrouter/auto') return 'openrouter-auto';
  return modelId.split('/').at(-1) || modelId;
}

function familyFromModelId(modelId: string): string {
  const id = modelId.toLowerCase();
  return MODEL_FAMILIES.find((family) => id.includes(family)) ?? 'openrouter';
}

function releaseDateFromCreated(created?: number): string {
  if (!created) return '';
  return new Date(created * 1000).toISOString().slice(0, 10);
}

export class OpenRouterProvider extends ApiKeyProvider implements Provider {
  readonly id = 'openrouter';
  readonly displayName = 'OpenRouter';
  protected readonly missingKeyMessage = 'Set OPENROUTER_API_KEY to enable OpenRouter models.';

  readonly capabilities: ProviderCapabilities = {
    streaming: true,
    extendedThinking: true,
    thinkingModes: 'granular',
    maxContextWindow: 1_000_000,
    functionCalling: true,
    vision: true,
  };

  static readonly BASE_URL = 'https://openrouter.ai/api';
  static readonly MODELS_URL = 'https://openrouter.ai/api/v1/models/user';
  static readonly KEY_URL = 'https://openrouter.ai/api/v1/key';
  static readonly CREDITS_URL = 'https://openrouter.ai/api/v1/credits';
  static readonly DEFAULT_MODEL = 'anthropic/claude-sonnet-4.6';
  static readonly MAX_API_MODELS = 30;

  static readonly FALLBACK_MODELS: ModelInfo[] = staticModels(
    { family: 'openrouter', provider: 'openrouter', contextWindow: 200_000 },
    [
      {
        id: 'openrouter/auto',
        name: 'OpenRouter Auto',
        alias: 'openrouter-auto',
        contextWindow: 1_000_000,
        description: 'OpenRouter automatic model routing',
      },
      {
        id: 'anthropic/claude-sonnet-4.6',
        name: 'Claude Sonnet 4.6 (OpenRouter)',
        alias: 'openrouter-sonnet',
        family: 'sonnet',
        description: 'Claude Sonnet through OpenRouter',
      },
      {
        id: 'anthropic/claude-opus-4.7',
        name: 'Claude Opus 4.7 (OpenRouter)',
        alias: 'openrouter-opus',
        family: 'opus',
        description: 'Claude Opus through OpenRouter',
      },
      {
        id: 'anthropic/claude-haiku-4.5',
        name: 'Claude Haiku 4.5 (OpenRouter)',
        alias: 'openrouter-haiku',
        family: 'haiku',
        description: 'Claude Haiku through OpenRouter',
      },
    ]
  );

  private modelCache: ModelInfo[] | null = null;
  private lastAuthError: string | undefined;

  protected override credentialsChanged(): void {
    super.credentialsChanged();
    this.lastAuthError = undefined;
  }

  clearModelCache(): void {
    this.modelCache = null;
  }

  isAvailable(): boolean {
    const apiKey = this.getApiKey();
    return !!apiKey && isProbablyOpenRouterKey(apiKey);
  }

  protected envApiKey(): string | undefined {
    return this.env.OPENROUTER_API_KEY?.trim();
  }

  private getAllowedModelIds(): Set<string> | null {
    const envConfigured = this.env.OPENROUTER_ALLOWED_MODELS ?? this.env.OPENROUTER_MODEL_ALLOWLIST;
    const configured = envConfigured ?? this.env.HYPERNEO_PROVIDER_MODEL_ALLOWLISTS;
    if (!configured?.trim()) return null;

    const ids = configured
      .split(/[\n,]/)
      .map((id) => id.trim())
      .filter(Boolean)
      .map((entry) => {
        if (envConfigured !== undefined) return entry;
        const [provider, ...rest] = entry.split(':');
        return provider === this.id && rest.length > 0 ? rest.join(':') : '';
      })
      .filter(Boolean);

    return ids.length > 0 ? new Set(ids) : null;
  }

  private getConfiguredAllowedModels(): ModelInfo[] {
    const allowedIds = this.getAllowedModelIds();
    if (!allowedIds) return [];

    return Array.from(allowedIds).map((id) => this.toModelInfo({ id }));
  }

  async getModels(): Promise<ModelInfo[]> {
    if (!this.isAvailable()) return [];
    if (this.modelCache) return this.modelCache;

    const credentialsVersion = this.credentialsVersion;
    try {
      return await this.fetchCurrentModels();
    } catch (error) {
      if (credentialsVersion !== this.credentialsVersion) {
        this.clearModelCache();
        throw error;
      }
      if (error instanceof OpenRouterModelAuthError) return [];
      const fallback = this.getConfiguredAllowedModels();
      this.modelCache = fallback.length > 0 ? fallback : OpenRouterProvider.FALLBACK_MODELS;
      return this.modelCache;
    }
  }

  async listRemoteModels(options?: ListRemoteModelsOptions): Promise<ModelInfo[]> {
    if (!this.isAvailable()) return [];
    if (!options?.force && this.modelCache) return this.modelCache;
    return this.fetchCurrentModels();
  }

  private async fetchCurrentModels(): Promise<ModelInfo[]> {
    const credentialsVersion = this.credentialsVersion;
    const models = await this.fetchModels();
    if (credentialsVersion !== this.credentialsVersion) {
      this.clearModelCache();
      throw new Error('OpenRouter credentials changed during model discovery');
    }
    return models;
  }

  ownsModel(modelId: string): boolean {
    return (
      modelId === 'openrouter/auto' ||
      /^[a-z0-9][a-z0-9._-]+\/[a-z0-9][a-z0-9._:-]+$/i.test(modelId)
    );
  }

  getModelForTier(tier: ModelTier): string | undefined {
    return {
      opus: 'anthropic/claude-opus-4.7',
      haiku: 'anthropic/claude-haiku-4.5',
      sonnet: OpenRouterProvider.DEFAULT_MODEL,
      default: OpenRouterProvider.DEFAULT_MODEL,
    }[tier];
  }

  buildSdkConfig(modelId: string, sessionConfig?: ProviderSessionConfig): ProviderSdkConfig {
    const apiKey = this.requireApiKey(
      'OpenRouter API key not configured. Set OPENROUTER_API_KEY.',
      sessionConfig?.apiKey
    );
    if (!isProbablyOpenRouterKey(apiKey)) throw new Error(KEY_SHAPE_MESSAGE);

    const allowedIds = this.getAllowedModelIds();
    if (allowedIds && !allowedIds.has(modelId)) {
      throw new Error(
        `OpenRouter model '${modelId}' is not in the configured allowlist. Update it in Settings → Models → OpenRouter Model Allowlist.`
      );
    }

    const baseUrl = sessionConfig?.baseUrl || OpenRouterProvider.BASE_URL;
    const routingModelId = this.ownsModel(modelId) ? modelId : OpenRouterProvider.DEFAULT_MODEL;

    return anthropicSdkConfig({
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: apiKey,
      ANTHROPIC_API_KEY: '',
      ...singleModelEnv(routingModelId),
    });
  }

  translateModelIdForSdk(_modelId: string): string {
    return 'default';
  }

  getUsage(): Promise<ProviderUsageResult> {
    return this.readUsage(
      (apiKey) => {
        const headers = { Authorization: `Bearer ${apiKey}` };
        return Promise.all([
          this.fetchUsage(OpenRouterProvider.KEY_URL, headers),
          this.fetchUsage(OpenRouterProvider.CREDITS_URL, headers),
        ]);
      },
      (key, credits) => ({
        windows: openrouterUsageWindows(key),
        balances: openrouterBalances(credits),
      })
    );
  }

  async getAuthStatus(): Promise<ProviderAuthStatusInfo> {
    const apiKey = this.getApiKey();
    const unusable = !apiKey
      ? this.missingKeyMessage
      : !isProbablyOpenRouterKey(apiKey)
        ? KEY_SHAPE_MESSAGE
        : undefined;
    if (unusable) return { isAuthenticated: false, method: 'api_key', error: unusable };

    return {
      isAuthenticated: this.lastAuthError === undefined,
      method: 'api_key',
      credentialVersion: this.credentialsVersion,
      error: this.lastAuthError,
      errorKind: this.lastAuthError ? 'credential' : undefined,
    };
  }

  private async fetchModels(): Promise<ModelInfo[]> {
    const credentialsVersion = this.credentialsVersion;
    const response = await this.fetchImpl(OpenRouterProvider.MODELS_URL, {
      headers: {
        Authorization: `Bearer ${this.getApiKey()}`,
      },
    });

    if (response.status === 401 || response.status === 403) {
      if (credentialsVersion !== this.credentialsVersion) {
        throw new Error('OpenRouter credentials changed during model discovery');
      }
      this.lastAuthError =
        'OPENROUTER_API_KEY was rejected by OpenRouter. Check the key value and account credits.';
      throw new OpenRouterModelAuthError(this.lastAuthError);
    }
    if (!response.ok) {
      throw new Error(`OpenRouter model listing returned HTTP ${response.status}`);
    }

    const allowedIds = this.getAllowedModelIds();
    const body = (await response.json()) as OpenRouterModelsResponse;
    const models = (body.data ?? [])
      .filter((model) => typeof model.id === 'string' && model.id.length > 0)
      .filter((model) =>
        allowedIds
          ? allowedIds.has(model.id)
          : !SYSTEM_MODEL_PREFIXES.some((prefix) => model.id.startsWith(prefix))
      )
      .map((model) => this.toModelInfo(model));
    this.modelCache = models;
    this.lastAuthError = undefined;
    return this.modelCache;
  }

  private toModelInfo(model: OpenRouterModel): ModelInfo {
    const contextWindow =
      model.context_length ??
      model.top_provider?.context_length ??
      this.capabilities.maxContextWindow;

    return {
      id: model.id,
      name: model.name || model.id,
      alias: providerModelAlias(model.id),
      family: familyFromModelId(model.id),
      provider: 'openrouter',
      contextWindow,
      description: model.description || model.name || model.id,
      releaseDate: releaseDateFromCreated(model.created),
      available: true,
      preferContextWindowMetadata: true,
    };
  }
}
