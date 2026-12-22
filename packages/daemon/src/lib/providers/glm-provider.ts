import type {
  ListRemoteModelsOptions,
  ModelTier,
  Provider,
  ProviderCapabilities,
  ProviderSdkConfig,
  ProviderSessionConfig,
  ProviderUsageResult,
} from '@hyperneo/shared/provider';
import type { ModelInfo, ThinkingEffort } from '@hyperneo/shared';
import { THINKING_EFFORTS } from '@hyperneo/shared';
import { ApiKeyProvider } from './shared/api-key-provider.ts';
import { fetchRemoteModelList } from './shared/model-list.js';
import {
  mergeDiscoveredModels,
  ProviderDiscoveryCache,
  providerDiscoveryFingerprint,
} from './shared/discovery-cache.js';
import { glmUsageWindows } from './glm-usage.ts';
import { PROVIDER_REQUEST_TIMEOUT_MS } from './shared/request-timeout.ts';

export class GlmProvider extends ApiKeyProvider implements Provider {
  readonly id = 'glm';
  readonly displayName = 'Z.ai';
  protected readonly missingKeyMessage = 'Set GLM_API_KEY or ZHIPU_API_KEY to enable GLM models.';

  readonly capabilities: ProviderCapabilities = {
    streaming: true,
    extendedThinking: true,
    thinkingModes: 'granular',
    maxContextWindow: 1_000_000,
    functionCalling: true,
    vision: true,
    nativeWebTools: true,
  };

  static readonly BASE_URL = 'https://open.bigmodel.cn/api/anthropic';
  static readonly MODEL_LIST_URL = 'https://open.bigmodel.cn/api/paas/v4/models';
  static readonly USAGE_URL = 'https://open.bigmodel.cn/api/monitor/usage/quota/limit';

  static readonly MODELS: ModelInfo[] = [
    {
      id: 'glm-5',
      name: 'GLM-5',
      alias: 'glm',
      family: 'glm',
      provider: 'glm',
      contextWindow: 200000,
      preferContextWindowMetadata: true,
      description: "GLM-5 · Zhipu AI's Next-Generation Frontier Model",
      releaseDate: '2026-02-11',
      available: true,
    },
    {
      id: 'glm-5.1',
      name: 'GLM-5.1',
      alias: 'glm-5.1',
      family: 'glm',
      provider: 'glm',
      contextWindow: 200000,
      preferContextWindowMetadata: true,
      description: 'GLM-5.1 · Enhanced reasoning and instruction following',
      releaseDate: '2026-04-08',
      available: true,
    },
    {
      id: 'glm-5.2[1m]',
      name: 'GLM-5.2',
      alias: 'glm-5.2',
      family: 'glm',
      provider: 'glm',
      contextWindow: 1_000_000,
      preferContextWindowMetadata: true,
      description: 'GLM-5.2 · 1M context window, recommended thinking mode "max"',
      releaseDate: '2026-06-10',
      available: true,
    },
    {
      id: 'glm-5.3[1m]',
      name: 'GLM-5.3',
      alias: 'glm-5.3',
      family: 'glm',
      provider: 'glm',
      contextWindow: 1_000_000,
      preferContextWindowMetadata: true,
      description: 'GLM-5.3 · 1M context window, post-trained for long-horizon coding',
      releaseDate: '2026-08-14',
      available: true,
    },
    {
      id: 'glm-5.4[1m]',
      name: 'GLM-5.4',
      alias: 'glm-5.4',
      family: 'glm',
      provider: 'glm',
      contextWindow: 1_000_000,
      preferContextWindowMetadata: true,
      description: 'GLM-5.4 · 1M context window, image input and function calling',
      releaseDate: '2026-11-23',
      available: true,
    },
    {
      id: 'glm-5.3-flash[1m]',
      name: 'GLM-5.3-Flash',
      alias: 'glm-5.3-flash',
      family: 'glm',
      provider: 'glm',
      contextWindow: 1_000_000,
      preferContextWindowMetadata: true,
      description:
        'GLM-5.3-Flash · 1M context window, natively multimodal MoE (320B-A18B), formerly Ox Alpha',
      releaseDate: '2026-08-26',
      available: true,
    },
    {
      id: 'glm-5-turbo',
      name: 'GLM-5-Turbo',
      alias: 'glm-5-turbo',
      family: 'glm',
      provider: 'glm',
      contextWindow: 200000,
      preferContextWindowMetadata: true,
      description: 'GLM-5-Turbo · Optimized for long-chain agent tasks and tool calling',
      releaseDate: '2026-03-15',
      available: true,
    },
    {
      id: 'glm-5v-turbo',
      name: 'GLM-5V-Turbo',
      alias: 'glm-5v-turbo',
      family: 'glm',
      provider: 'glm',
      contextWindow: 200000,
      preferContextWindowMetadata: true,
      description: 'GLM-5V-Turbo · Vision-capable turbo model optimized for multimodal agent tasks',
      releaseDate: '2026-05-01',
      available: true,
    },
    {
      id: 'glm-4.7',
      name: 'GLM-4.7',
      alias: 'glm-4.7',
      family: 'glm',
      provider: 'glm',
      contextWindow: 200000,
      preferContextWindowMetadata: true,
      description: 'GLM-4.7 · Zhipu AI high-performance model',
      releaseDate: '2025-12-01',
      available: true,
    },
  ];

  private static readonly DISCOVERED_CONTEXT_WINDOW_BY_BASE_ID: Record<string, number> = {
    'glm-4.5': 128_000,
    'glm-4.5-air': 128_000,
    'glm-4.6': 200_000,
    'glm-4.7-flash': 200_000,
    'glm-4.7-flashx': 200_000,
    'glm-5.3-flashx': 1_000_000,
  };

  private readonly discoveryCache = new ProviderDiscoveryCache();
  private static readonly DISCOVERED_MODEL_CONTEXT_WINDOW = 128_000;

  clearModelCache(): void {
    this.discoveryCache.clear();
  }

  protected envApiKey(): string | undefined {
    return this.env.GLM_API_KEY || this.env.ZHIPU_API_KEY;
  }

  getUsage(): Promise<ProviderUsageResult> {
    return this.readUsage(
      async (apiKey) => [await this.fetchUsage(GlmProvider.USAGE_URL, { Authorization: apiKey })],
      (payload) => ({ windows: glmUsageWindows(payload) })
    );
  }

  async getModels(): Promise<ModelInfo[]> {
    const apiKey = this.getApiKey();
    if (!apiKey) return [];
    await this.verifyCredentials({
      baseUrl: GlmProvider.BASE_URL,
      apiKey,
      model: 'glm-5-turbo',
    });
    try {
      const discovered = await this.listRemoteModels();
      const staticBaseIds = new Set(GlmProvider.MODELS.map((m) => GlmProvider.baseModelId(m.id)));
      const discoveredOnly = discovered.filter(
        (m) => !staticBaseIds.has(GlmProvider.baseModelId(m.id))
      );
      return mergeDiscoveredModels(GlmProvider.MODELS, discoveredOnly);
    } catch {
      return GlmProvider.MODELS;
    }
  }

  private discoveryFingerprint(): string {
    return providerDiscoveryFingerprint({
      baseUrl: GlmProvider.MODEL_LIST_URL,
      credentialKey: this.getApiKey(),
    });
  }

  async listRemoteModels(options: ListRemoteModelsOptions = {}): Promise<ModelInfo[]> {
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error('Z.ai API key not configured');
    const credentialsVersion = this.credentialsVersion;
    const fingerprint = this.discoveryFingerprint();
    if (!options.force) {
      const cached = this.discoveryCache.get(fingerprint);
      if (cached) return cached;
    }
    const models = await fetchRemoteModelList({
      url: GlmProvider.MODEL_LIST_URL,
      headers: { Authorization: `Bearer ${apiKey}` },
      fetchImpl: this.fetchImpl,
    });
    if (credentialsVersion !== this.credentialsVersion) {
      this.clearModelCache();
      throw new Error('Z.ai credentials changed during model discovery');
    }
    const discovered = models
      .filter((model) => this.ownsModel(model.id))
      .map((model) => this.toRemoteModelInfo(model));
    this.discoveryCache.set(fingerprint, discovered);
    return discovered;
  }

  private static baseModelId(id: string): string {
    return id.toLowerCase().replace(/(\[1m\])+$/, '');
  }

  private static staticModelForBaseId(baseId: string): ModelInfo | undefined {
    return GlmProvider.MODELS.find((candidate) => GlmProvider.baseModelId(candidate.id) === baseId);
  }

  private static contextWindowForBaseId(baseId: string): number {
    const staticModel = GlmProvider.staticModelForBaseId(baseId);
    if (staticModel) return staticModel.contextWindow;
    return (
      GlmProvider.DISCOVERED_CONTEXT_WINDOW_BY_BASE_ID[baseId] ??
      GlmProvider.DISCOVERED_MODEL_CONTEXT_WINDOW
    );
  }

  private toRemoteModelInfo(model: { id: string; name?: string }): ModelInfo {
    const baseId = GlmProvider.baseModelId(model.id);
    const staticModel = GlmProvider.staticModelForBaseId(baseId);
    if (staticModel) return { ...staticModel, id: model.id };
    return {
      id: model.id,
      name: model.name ?? model.id,
      alias: model.id,
      family: 'glm',
      provider: this.id,
      contextWindow: GlmProvider.contextWindowForBaseId(baseId),
      preferContextWindowMetadata: true,
      thinkingModes: this.capabilities.thinkingModes,
      description: `${model.name ?? model.id} via Z.ai`,
      releaseDate: '',
      available: true,
    };
  }

  ownsModel(modelId: string): boolean {
    return modelId === 'glm-5' || modelId.toLowerCase().startsWith('glm-');
  }

  getModelForTier(_tier: ModelTier): string | undefined {
    return 'glm-5-turbo';
  }

  getModelEffortLevels(): ThinkingEffort[] {
    return [...THINKING_EFFORTS];
  }

  buildSdkConfig(modelId: string, sessionConfig?: ProviderSessionConfig): ProviderSdkConfig {
    const apiKey = sessionConfig?.apiKey || this.getApiKey();
    if (!apiKey) {
      throw new Error('Z.ai API key not configured');
    }

    const baseUrl = sessionConfig?.baseUrl || GlmProvider.BASE_URL;

    const normalisedModelId = modelId.toLowerCase();

    const baseModelId = normalisedModelId.replace(/(\[1m\])+$/, '');
    const routingBaseModelId = baseModelId.startsWith('glm-') ? baseModelId : 'glm-5-turbo';
    const contextWindow = GlmProvider.contextWindowForBaseId(routingBaseModelId);
    const routingModelId =
      GlmProvider.staticModelForBaseId(routingBaseModelId)?.id ?? routingBaseModelId;

    const envVars: Record<string, string> = {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: apiKey,
      API_TIMEOUT_MS: PROVIDER_REQUEST_TIMEOUT_MS,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(contextWindow),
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
    return 'glm-5-turbo';
  }
}
