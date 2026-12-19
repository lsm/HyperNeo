import type { ModelInfo, ThinkingEffort } from '@hyperneo/shared';
import { THINKING_EFFORTS } from '@hyperneo/shared';
import type {
  CuratedModel,
  ListRemoteModelsOptions,
  ModelTier,
  Provider,
  ProviderAuthStatusInfo,
  ProviderCapabilities,
  ProviderCredentials,
  ProviderSdkConfig,
  ProviderSessionConfig,
  ProviderUsageResult,
} from '@hyperneo/shared/provider';
import { applyRecordedFailureToAuthStatus } from './provider-failure-store.js';
import { probeAnthropicCompatCredentials } from './shared/credential-probe.js';
import { fetchRemoteModelList, type RemoteModel } from './shared/model-list.js';
import {
  mergeDiscoveredModels,
  ProviderDiscoveryCache,
  providerDiscoveryFingerprint,
} from './shared/discovery-cache.js';
import { deepseekBalances } from './deepseek-balance.ts';
import { PROVIDER_REQUEST_TIMEOUT_MS } from './shared/request-timeout.ts';
import { fetchUsageJson } from './shared/usage-request.ts';

export class DeepSeekProvider implements Provider {
  readonly id = 'deepseek';
  readonly displayName = 'DeepSeek';

  readonly capabilities: ProviderCapabilities = {
    streaming: true,
    extendedThinking: true,
    thinkingModes: 'granular',
    maxContextWindow: 1_000_000,
    functionCalling: true,
    vision: false,
  };

  static readonly BASE_URL = 'https://api.deepseek.com/anthropic';
  static readonly MODEL_LIST_URL = 'https://api.deepseek.com/models';
  static readonly BALANCE_URL = 'https://api.deepseek.com/user/balance';
  static readonly DEFAULT_MODEL = 'deepseek-v4-pro';

  static readonly MODELS: ModelInfo[] = [
    {
      id: 'deepseek-v4-pro',
      name: 'DeepSeek V4 Pro',
      alias: 'deepseek-pro',
      family: 'deepseek',
      provider: 'deepseek',
      contextWindow: 1_000_000,
      preferContextWindowMetadata: true,
      description: 'DeepSeek V4 Pro · Flagship reasoning model',
      releaseDate: '2026-04-24',
      available: true,
      thinkingModes: 'granular',
    },
    {
      id: 'deepseek-v4-flash',
      name: 'DeepSeek V4 Flash',
      alias: 'deepseek-flash',
      family: 'deepseek',
      provider: 'deepseek',
      contextWindow: 1_000_000,
      preferContextWindowMetadata: true,
      description: 'DeepSeek V4 Flash · Fast, cost-efficient reasoning model',
      releaseDate: '2026-04-24',
      available: true,
      thinkingModes: 'granular',
    },
  ];

  private credentials: ProviderCredentials | null = null;
  private curatedModels: CuratedModel[] | undefined;
  private credentialsVersion = 0;
  private credentialSignature: string | undefined;
  private readonly probeCache = new Map<string, { at: number; result: Promise<void> }>();
  private readonly discoveryCache = new ProviderDiscoveryCache();
  private static readonly PROBE_TTL_MS = 30_000;
  private static readonly DISCOVERED_MODEL_CONTEXT_WINDOW = 128_000;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  setCredentials(credentials: ProviderCredentials): void {
    const signature = JSON.stringify(credentials);
    if (signature !== this.credentialSignature) {
      this.credentialsVersion++;
      this.probeCache.clear();
      this.clearModelCache();
    }
    this.credentialSignature = signature;
    this.credentials = credentials;
  }

  clearModelCache(): void {
    this.discoveryCache.clear();
  }

  getCredentials(): ProviderCredentials | null {
    return this.credentials;
  }

  getApiKey(): string | undefined {
    return (
      this.env.DEEPSEEK_API_KEY ||
      (this.credentials?.type === 'api_key' ? this.credentials.apiKey : undefined)
    );
  }

  isAvailable(): boolean {
    return !!this.getApiKey();
  }

  async getAuthStatus(): Promise<ProviderAuthStatusInfo> {
    const apiKey = this.getApiKey();
    return applyRecordedFailureToAuthStatus(this.id, {
      isAuthenticated: !!apiKey,
      method: 'api_key',
      credentialVersion: this.credentialsVersion,
      error: apiKey ? undefined : 'Set DEEPSEEK_API_KEY to enable DeepSeek models.',
    });
  }

  async getUsage(): Promise<ProviderUsageResult> {
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error('DeepSeek API key not configured');
    const credentialsVersion = this.credentialsVersion;
    const payload = await fetchUsageJson({
      url: DeepSeekProvider.BALANCE_URL,
      headers: { Authorization: `Bearer ${apiKey}` },
      providerName: 'DeepSeek',
      fetchImpl: this.fetchImpl,
    });
    if (credentialsVersion !== this.credentialsVersion) {
      throw new Error('DeepSeek API key changed while reading the usage.');
    }
    if (payload === null) {
      return { supported: false, provider: this.id, reason: 'not_supported' };
    }
    return {
      supported: true,
      provider: this.id,
      windows: [],
      balances: deepseekBalances(payload),
    };
  }

  private async verifyCredentials(baseUrl: string, apiKey: string, model: string): Promise<void> {
    const cacheKey = `${baseUrl}::${apiKey}::${model}`;
    const cached = this.probeCache.get(cacheKey);
    if (cached && Date.now() - cached.at < DeepSeekProvider.PROBE_TTL_MS) {
      await cached.result;
      return;
    }
    const result = probeAnthropicCompatCredentials({
      baseUrl,
      apiKey,
      model,
      providerName: 'DeepSeek',
      fetchImpl: this.fetchImpl,
    })
      .then(() => undefined)
      .catch((err) => {
        this.probeCache.delete(cacheKey);
        throw err;
      });
    this.probeCache.set(cacheKey, { at: Date.now(), result });
    await result;
  }

  async getModels(): Promise<ModelInfo[]> {
    const apiKey = this.getApiKey();
    if (!apiKey) return this.mergeCuratedModels(DeepSeekProvider.MODELS);
    let models: ModelInfo[];
    try {
      const discovered = await this.listRemoteModels({ discoveryOnly: true });
      models = discovered.length ? discovered : this.mergeCuratedModels(DeepSeekProvider.MODELS);
    } catch {
      models = this.mergeCuratedModels(DeepSeekProvider.MODELS);
    }
    await this.verifyCredentials(
      DeepSeekProvider.BASE_URL,
      apiKey,
      this.getModelForTier('opus') ?? DeepSeekProvider.DEFAULT_MODEL
    );
    return models;
  }

  setCuratedModels(models: CuratedModel[] | undefined): void {
    this.curatedModels = models;
  }

  isCuratedModelVisible(modelId: string): boolean {
    const discovered = this.discoveryCache.get(this.discoveryFingerprint());
    return !discovered?.length || discovered.some((model) => model.id === modelId);
  }

  getCachedModels(): ModelInfo[] | null {
    const discovered = this.discoveryCache.get(this.discoveryFingerprint());
    if (discovered?.length) return discovered;
    if (!this.curatedModels?.length) return null;
    return this.mergeCuratedModels(DeepSeekProvider.MODELS);
  }

  private mergeCuratedModels(models: ModelInfo[]): ModelInfo[] {
    if (!this.curatedModels?.length) return models;
    const merged = [...models];
    const present = new Set(merged.map((model) => model.id));
    for (const curated of this.curatedModels) {
      if (!this.ownsModel(curated.id)) continue;
      const info = this.toRemoteModelInfo({ id: curated.id, name: curated.name });
      if (info && !present.has(info.id)) {
        merged.push(info);
        present.add(info.id);
      }
    }
    return merged;
  }

  private discoveryFingerprint(): string {
    return providerDiscoveryFingerprint({
      baseUrl: DeepSeekProvider.MODEL_LIST_URL,
      credentialKey: this.getApiKey(),
    });
  }

  async listRemoteModels(options: ListRemoteModelsOptions = {}): Promise<ModelInfo[]> {
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error('DeepSeek API key not configured');
    const credentialsVersion = this.credentialsVersion;
    const fingerprint = this.discoveryFingerprint();
    if (!options.force) {
      const cached = this.discoveryCache.get(fingerprint);
      if (cached) return cached;
    }
    const models = await fetchRemoteModelList({
      url: DeepSeekProvider.MODEL_LIST_URL,
      headers: { Authorization: `Bearer ${apiKey}` },
      fetchImpl: this.fetchImpl,
    });
    if (credentialsVersion !== this.credentialsVersion) {
      this.clearModelCache();
      throw new Error('DeepSeek credentials changed during model discovery');
    }
    const contextByModel = new Map<string, number>();
    for (const model of models) {
      const resolved = DeepSeekProvider.resolveModelId(model.id);
      if (!resolved || model.contextWindow === undefined) continue;
      if (!contextByModel.has(resolved) || model.id.toLowerCase() === resolved.toLowerCase()) {
        contextByModel.set(resolved, model.contextWindow);
      }
    }
    const remoteIds = new Set(models.map((model) => model.id.toLowerCase()));
    const discovered = mergeDiscoveredModels(
      [],
      models
        .filter((model) => this.ownsModel(model.id))
        .filter((model) => {
          const resolved = DeepSeekProvider.resolveModelId(model.id)!.toLowerCase();
          return model.id.toLowerCase() === resolved || !remoteIds.has(resolved);
        })
        .map((model) =>
          this.toRemoteModelInfo({
            ...model,
            contextWindow:
              model.contextWindow ?? contextByModel.get(DeepSeekProvider.resolveModelId(model.id)!),
          })
        )
    );
    this.discoveryCache.set(fingerprint, discovered);
    if (options.discoveryOnly || discovered.length) return discovered;
    return this.mergeCuratedModels(discovered);
  }

  private toRemoteModelInfo(model: RemoteModel): ModelInfo {
    const staticModel = DeepSeekProvider.MODELS.find(
      (candidate) => candidate.id === DeepSeekProvider.resolveModelId(model.id)
    );
    return {
      ...staticModel,
      id: staticModel?.id ?? model.id,
      name: model.name ?? staticModel?.name ?? model.id,
      alias: staticModel?.alias ?? model.id,
      family: 'deepseek',
      provider: this.id,
      contextWindow:
        model.contextWindow ??
        staticModel?.contextWindow ??
        DeepSeekProvider.DISCOVERED_MODEL_CONTEXT_WINDOW,
      preferContextWindowMetadata: true,
      thinkingModes: this.capabilities.thinkingModes,
      description: staticModel?.description ?? `${model.name ?? model.id} via DeepSeek`,
      releaseDate: staticModel?.releaseDate ?? '',
      available: true,
    };
  }

  ownsModel(modelId: string): boolean {
    return DeepSeekProvider.resolveModelId(modelId) !== undefined;
  }

  private static resolveModelId(modelId: string): string | undefined {
    const normalized = modelId.toLowerCase();
    const staticModel = DeepSeekProvider.MODELS.find(
      (model) => model.id.toLowerCase() === normalized || model.alias.toLowerCase() === normalized
    )?.id;
    if (staticModel) return staticModel;
    return normalized.startsWith('deepseek-') && !normalized.includes(':') ? modelId : undefined;
  }

  getModelForTier(tier: ModelTier): string | undefined {
    const discovered = this.discoveryCache.get(this.discoveryFingerprint());
    if (!discovered?.length)
      return tier === 'opus' ? DeepSeekProvider.DEFAULT_MODEL : DeepSeekProvider.MODELS[1].id;
    const preferred = (keyword: string) =>
      discovered.find((model) => `${model.id} ${model.name}`.toLowerCase().includes(keyword));
    return (preferred(tier === 'opus' ? 'pro' : 'flash') ?? preferred('flash') ?? discovered[0]).id;
  }

  getModelEffortLevels(): ThinkingEffort[] {
    return [...THINKING_EFFORTS];
  }

  buildSdkConfig(modelId: string, sessionConfig?: ProviderSessionConfig): ProviderSdkConfig {
    const apiKey = sessionConfig?.apiKey || this.getApiKey();
    if (!apiKey) throw new Error('DeepSeek API key not configured');

    const routingModelId =
      DeepSeekProvider.resolveModelId(modelId) ?? DeepSeekProvider.DEFAULT_MODEL;
    const staticModel = DeepSeekProvider.MODELS.find((model) => model.id === routingModelId);
    const discoveredModel = this.discoveryCache
      .get(this.discoveryFingerprint())
      ?.find((model) => model.id === routingModelId);
    const contextWindow =
      discoveredModel?.contextWindow ??
      staticModel?.contextWindow ??
      DeepSeekProvider.DISCOVERED_MODEL_CONTEXT_WINDOW;
    return {
      envVars: {
        ANTHROPIC_BASE_URL: sessionConfig?.baseUrl || DeepSeekProvider.BASE_URL,
        ANTHROPIC_AUTH_TOKEN: apiKey,
        ANTHROPIC_API_KEY: '',
        API_TIMEOUT_MS: PROVIDER_REQUEST_TIMEOUT_MS,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(contextWindow),
        ANTHROPIC_DEFAULT_HAIKU_MODEL: routingModelId,
        ANTHROPIC_DEFAULT_SONNET_MODEL: routingModelId,
        ANTHROPIC_DEFAULT_OPUS_MODEL: routingModelId,
      },
      isAnthropicCompatible: true,
      apiVersion: 'v1',
    };
  }

  translateModelIdForSdk(modelId: string): string {
    const resolvedModelId = DeepSeekProvider.resolveModelId(modelId);
    if (resolvedModelId === 'deepseek-v4-pro') return 'claude-opus-4-6[1m]';
    if (resolvedModelId === 'deepseek-v4-flash') return 'claude-sonnet-4-6[1m]';
    return resolvedModelId ?? 'claude-sonnet-4-6[1m]';
  }

  getTitleGenerationModel(): string {
    return 'deepseek-v4-flash';
  }

  async shutdown(): Promise<void> {}
}
