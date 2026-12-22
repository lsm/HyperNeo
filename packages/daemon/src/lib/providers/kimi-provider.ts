import { getProviderConfig } from '../config-file.ts';
import type { ModelInfo, ThinkingEffort } from '@hyperneo/shared';
import { THINKING_EFFORTS } from '@hyperneo/shared';
import type {
  CuratedModel,
  ListRemoteModelsOptions,
  ModelTier,
  Provider,
  ProviderCapabilities,
  ProviderCredentials,
  ProviderSdkConfig,
  ProviderSessionConfig,
  ProviderUsageResult,
  UsageWindow,
} from '@hyperneo/shared/provider';
import { ApiKeyProvider } from './shared/api-key-provider.ts';
import { buildModelListUrl, fetchRemoteModelList } from './shared/model-list.js';
import { ProviderDiscoveryCache, providerDiscoveryFingerprint } from './shared/discovery-cache.js';
import { PROVIDER_REQUEST_TIMEOUT_MS } from './shared/request-timeout.ts';

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export type KimiRegion = 'china' | 'global';

const VALID_REGIONS: ReadonlySet<KimiRegion> = new Set<KimiRegion>(['china', 'global']);

export const KIMI_REGION_ENDPOINTS: Record<
  KimiRegion,
  { anthropicBaseUrl: string; openAiBaseUrl: string; modelId: string }
> = {
  china: {
    anthropicBaseUrl: 'https://api.kimi.com/coding',
    openAiBaseUrl: 'https://api.kimi.com/coding/v1',
    modelId: 'kimi-for-coding',
  },
  global: {
    anthropicBaseUrl: 'https://api.moonshot.ai/anthropic',
    openAiBaseUrl: 'https://api.moonshot.ai/v1',
    modelId: 'kimi-k2.7-code',
  },
};

export function resolveKimiRegion(region: unknown): KimiRegion {
  if (typeof region === 'string') {
    const normalised = region.toLowerCase() as KimiRegion;
    if (VALID_REGIONS.has(normalised)) {
      return normalised;
    }
  }
  return 'china';
}

type KimiRoute = { id: string; coding: string; platform: string };

const K31_PRO_HIGHSPEED = sameRoute('kimi-k3.1-pro-highspeed');
const K31_PRO = sameRoute('kimi-k3.1-pro');
const K3_256K = { id: 'k3-256k', coding: 'k3-256k', platform: 'kimi-k3-256k' };
const K3 = { id: 'kimi-k3[1m]', coding: 'k3', platform: 'kimi-k3' };
const K27_HIGHSPEED = {
  id: 'kimi-k2.7-code-highspeed',
  coding: 'kimi-for-coding-highspeed',
  platform: 'kimi-k2.7-code-highspeed',
};
const K27 = { id: 'kimi-k2.7-code', coding: 'kimi-for-coding', platform: 'kimi-k2.7-code' };
const K28_PREVIEW = { ...K27, id: 'kimi-for-coding' };

const KIMI_ROUTES = new Map<string, KimiRoute>([
  ['k3.1-pro-highspeed', K31_PRO_HIGHSPEED],
  ['kimi-k3.1-highspeed', K31_PRO_HIGHSPEED],
  ['kimi-k3.1-pro-highspeed', K31_PRO_HIGHSPEED],
  ['moonshot-k3.1-pro-highspeed', K31_PRO_HIGHSPEED],
  ['k3.1', K31_PRO],
  ['k3.1-pro', K31_PRO],
  ['kimi-k3.1', K31_PRO],
  ['kimi-k3.1-pro', K31_PRO],
  ['moonshot-k3.1', K31_PRO],
  ['moonshot-k3.1-pro', K31_PRO],
  ['k3-256k', K3_256K],
  ['kimi-k3-256k', K3_256K],
  ['moonshot-k3-256k', K3_256K],
  ['k3', K3],
  ['kimi-k3', K3],
  ['moonshot-k3', K3],
  ['kimi-k2.7-code-highspeed', K27_HIGHSPEED],
  ['kimi-for-coding-highspeed', K27_HIGHSPEED],
  ['kimi-k2.7-code', K27],
  ['kimi', K28_PREVIEW],
  ['kimi-for-coding', K28_PREVIEW],
]);

function sameRoute(id: string): KimiRoute {
  return { id, coding: id, platform: id };
}

function parseUrl(url: string): URL | null {
  try {
    return new URL(normalizeBaseUrl(url).toLowerCase());
  } catch {
    return null;
  }
}

type UsageRecord = Record<string, unknown>;

function asUsageRecord(value: unknown): UsageRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as UsageRecord)
    : null;
}

function usageNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function usageLabel(
  item: UsageRecord,
  detail: UsageRecord,
  window: UsageRecord,
  index: number,
  fallback: string
): string {
  for (const record of [item, detail]) {
    for (const key of ['name', 'title', 'scope']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
  }
  const duration = usageNumber(window.duration ?? item.duration ?? detail.duration);
  const rawUnit = window.timeUnit ?? item.timeUnit ?? detail.timeUnit;
  const timeUnit = typeof rawUnit === 'string' ? rawUnit.toUpperCase() : '';
  if (duration) {
    if (timeUnit.includes('MINUTE')) {
      return duration >= 60 && duration % 60 === 0
        ? `${duration / 60}h limit`
        : `${duration}m limit`;
    }
    if (timeUnit.includes('HOUR')) return `${duration}h limit`;
    if (timeUnit.includes('DAY')) return `${duration}d limit`;
    return `${duration}s limit`;
  }
  return fallback || `Limit #${index + 1}`;
}

function usageResetAt(record: UsageRecord): string | null {
  const value = record.reset_at ?? record.resetAt ?? record.reset_time ?? record.resetTime;
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))) {
    const seconds = usageNumber(value);
    if (seconds === null) return null;
    try {
      return new Date(seconds * 1000).toISOString();
    } catch {
      return null;
    }
  }
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  ) {
    return null;
  }
  try {
    return new Date(value).toISOString();
  } catch {
    return null;
  }
}

function toUsageWindow(item: UsageRecord, index: number, fallback = ''): UsageWindow | null {
  const detail = asUsageRecord(item.detail) ?? item;
  const limit = usageNumber(detail.limit);
  if (limit === null) return null;
  const remaining = usageNumber(detail.remaining);
  const used = usageNumber(detail.used) ?? (remaining === null ? 0 : limit - remaining);
  return {
    label: usageLabel(item, detail, asUsageRecord(item.window) ?? {}, index, fallback),
    used,
    limit,
    resetAt: usageResetAt(detail),
  };
}

function parseKimiUsageWindows(payload: unknown): UsageWindow[] {
  const record = asUsageRecord(payload);
  if (
    !record ||
    (record.usage !== undefined && !asUsageRecord(record.usage)) ||
    (record.limits !== undefined && !Array.isArray(record.limits))
  ) {
    throw new Error('Kimi usage response was malformed.');
  }
  const usage = asUsageRecord(record.usage);
  const windows = usage ? [toUsageWindow(usage, 0, 'Weekly limit')] : [];
  for (const [index, value] of (record.limits ?? []).entries()) {
    const item = asUsageRecord(value);
    if (item) windows.push(toUsageWindow(item, index));
  }
  return windows.filter((window): window is UsageWindow => window !== null);
}

export class KimiProvider extends ApiKeyProvider implements Provider {
  readonly id = 'kimi';
  readonly displayName = 'Kimi (Moonshot AI)';
  protected readonly missingKeyMessage =
    'Set KIMI_API_KEY or MOONSHOT_API_KEY to enable Kimi models.';

  readonly capabilities: ProviderCapabilities = {
    streaming: true,
    extendedThinking: true,
    thinkingModes: 'on',
    maxContextWindow: 1_048_576,
    functionCalling: true,
    vision: true,
  };

  static readonly BASE_URL = KIMI_REGION_ENDPOINTS.china.anthropicBaseUrl;
  static readonly OPENAI_BASE_URL = KIMI_REGION_ENDPOINTS.china.openAiBaseUrl;
  static readonly DEFAULT_MODEL = KIMI_REGION_ENDPOINTS.china.modelId;
  static readonly GLOBAL_MODEL = KIMI_REGION_ENDPOINTS.global.modelId;

  static readonly MODELS: ModelInfo[] = [
    {
      id: 'kimi-k3[1m]',
      name: 'Kimi K3',
      alias: 'k3',
      family: 'kimi',
      provider: 'kimi',
      contextWindow: 1_048_576,
      providerAliases: ['k3', 'kimi-k3', 'K3', 'Kimi-K3', 'k3[1m]', 'kimi-k3[1m]'],
      providerAliasPrefixes: ['moonshot-k3'],
      preferContextWindowMetadata: true,
      thinkingModes: 'granular',
      description: 'Kimi K3 · 1M context window reasoning model',
      releaseDate: '',
      available: true,
    },
    {
      id: 'k3-256k',
      name: 'Kimi K3 (256K)',
      alias: 'k3-256k',
      family: 'kimi',
      provider: 'kimi',
      contextWindow: 262_144,
      providerAliases: ['kimi-k3-256k'],
      providerAliasPrefixes: ['moonshot-k3-256k'],
      sdkModelIds: ['kimi-k3-256k'],
      preferContextWindowMetadata: true,
      thinkingModes: 'granular',
      description: 'Kimi K3 · 256K context (image only, no video)',
      releaseDate: '',
      available: true,
    },
    {
      id: 'kimi-k2.7-code-highspeed',
      name: 'Kimi K2.7 Code Highspeed',
      alias: 'kimi-k2.7-code-highspeed',
      family: 'kimi',
      provider: 'kimi',
      contextWindow: 262_144,
      providerAliases: ['kimi-k2.7-code-highspeed', 'kimi-for-coding-highspeed'],
      preferContextWindowMetadata: true,
      thinkingModes: 'on',
      description: 'Kimi K2.7 Code Highspeed · fast coding model',
      releaseDate: '',
      available: true,
    },
    {
      id: 'kimi-for-coding',
      name: 'Kimi K2.8 Preview',
      alias: 'kimi',
      family: 'kimi',
      provider: 'kimi',
      contextWindow: 1_048_576,
      providerAliases: ['KIMI', 'Kimi', 'kimi-k2.7-code', 'Kimi-K2.7-Code'],
      preferContextWindowMetadata: true,
      thinkingModes: 'granular',
      effortLevels: ['low', 'high', 'max'],
      description: 'Kimi K2.8 Preview · 1M context coding model with reasoning effort',
      releaseDate: '',
      available: true,
    },
  ];

  static readonly MODEL_EFFORT_LEVELS: Record<string, ThinkingEffort[]> = {
    'kimi-for-coding': ['low', 'high', 'max'],
  };

  static readonly MODEL_DEFAULT_EFFORT: Record<string, ThinkingEffort> = {
    'kimi-for-coding': 'high',
  };

  static readonly K31_MODELS: ModelInfo[] = [
    {
      id: 'kimi-k3.1-pro',
      name: 'Kimi K3.1 Pro',
      alias: 'k3.1',
      family: 'kimi',
      provider: 'kimi',
      contextWindow: 1_048_576,
      providerAliases: [
        'k3.1',
        'kimi-k3.1',
        'k3.1-pro',
        'K3.1',
        'Kimi-K3.1-Pro',
        'moonshot-k3.1',
        'moonshot-k3.1-pro',
      ],
      providerAliasPrefixes: ['moonshot-k3.1'],
      preferContextWindowMetadata: true,
      thinkingModes: 'granular',
      description: 'Kimi K3.1 Pro · 1M context flagship, always-on thinking with reasoning effort',
      releaseDate: '2026-10-24',
      available: true,
    },
    {
      id: 'kimi-k3.1-pro-highspeed',
      name: 'Kimi K3.1 Pro Highspeed',
      alias: 'kimi-k3.1-pro-highspeed',
      family: 'kimi',
      provider: 'kimi',
      contextWindow: 1_048_576,
      providerAliases: [
        'k3.1-pro-highspeed',
        'kimi-k3.1-highspeed',
        'Kimi-K3.1-Pro-Highspeed',
        'moonshot-k3.1-pro-highspeed',
      ],
      providerAliasPrefixes: ['moonshot-k3.1-pro-highspeed'],
      preferContextWindowMetadata: true,
      thinkingModes: 'granular',
      description: 'Kimi K3.1 Pro Highspeed · 1M context, 2-3× faster variant',
      releaseDate: '2026-10-24',
      available: true,
    },
  ];

  private static readonly KNOWN_MODELS: ModelInfo[] = [
    ...KimiProvider.MODELS,
    ...KimiProvider.K31_MODELS,
  ];

  private defaultRegion: KimiRegion = 'china';
  private curatedModels: CuratedModel[] | undefined;

  private readonly discoveryCache = new ProviderDiscoveryCache();

  constructor(
    env: NodeJS.ProcessEnv = process.env,
    _legacyBridgeFactory?: unknown,
    fetchImpl: typeof fetch = fetch
  ) {
    super(env, fetchImpl);
  }

  setCredentials(credentials: ProviderCredentials): void {
    super.setCredentials(credentials);
    this.credentialsChanged();
  }

  setDefaultRegion(region: KimiRegion): void {
    if (region !== this.defaultRegion) {
      this.discoveryCache.clear();
    }
    this.defaultRegion = region;
  }

  clearModelCache(): void {
    this.discoveryCache.clear();
  }

  getDefaultRegion(): KimiRegion {
    return this.defaultRegion;
  }

  static getBaseUrlForRegion(region: KimiRegion = 'china'): string {
    return KIMI_REGION_ENDPOINTS[region].anthropicBaseUrl;
  }

  static getOpenAiBaseUrlForRegion(region: KimiRegion = 'china'): string {
    return KIMI_REGION_ENDPOINTS[region].openAiBaseUrl;
  }

  static getModelIdForRegion(region: KimiRegion = 'china'): string {
    return KIMI_REGION_ENDPOINTS[region].modelId;
  }

  private static normalizeKimiModelId(modelId: string): string {
    return modelId
      .replace(/\[1m\]$/i, '')
      .trim()
      .toLowerCase();
  }

  private static hasOneMContextSuffix(modelId: string): boolean {
    return /\[1m\]$/i.test(modelId.trim());
  }

  static isKimiK3Model(modelId: string): boolean {
    return /^(?:kimi-|moonshot-)?k3(?:\.1)?(?:-|$)/.test(
      KimiProvider.normalizeKimiModelId(modelId)
    );
  }

  static isKimiK3OneMModel(modelId: string): boolean {
    return (
      KimiProvider.isKimiK3Model(modelId) &&
      !/^(?:(?:kimi-)?k3-256k$|moonshot-k3-256k)/.test(KimiProvider.normalizeKimiModelId(modelId))
    );
  }

  static isKimiK2Point8PreviewModel(modelId: string): boolean {
    return KIMI_ROUTES.get(KimiProvider.normalizeKimiModelId(modelId)) === K28_PREVIEW;
  }

  static isKimiK2Point7Model(modelId: string): boolean {
    const route = KIMI_ROUTES.get(KimiProvider.normalizeKimiModelId(modelId));
    return route === K27 || route === K27_HIGHSPEED;
  }

  private static isDiscoveredKimiModelId(modelId: string): boolean {
    const id = KimiProvider.normalizeKimiModelId(modelId);
    return !id.includes(':') && /^(?:(?:kimi|k3)(?:-|$)|moonshot-|k3\.1-)/.test(id);
  }

  static isCapacityTaggedModelId(modelId: string): boolean {
    return /-(8|32|128)k$/i.test(KimiProvider.normalizeKimiModelId(modelId));
  }

  private static discoveredThinkingModesFor(modelId: string): 'granular' | 'on' | 'off' {
    if (KimiProvider.isKimiK3Model(modelId)) return 'granular';
    if (KimiProvider.isKimiK2Point8PreviewModel(modelId)) return 'granular';
    if (KimiProvider.resolveContextWindow(modelId) < 65_536) return 'off';
    return 'on';
  }

  static resolveKimiTitleThinkingConfig(
    modelId: string
  ): { type: 'enabled'; budgetTokens: 16000 } | { type: 'disabled' } | undefined {
    if (KimiProvider.isKimiK3Model(modelId)) return undefined;
    if (
      KimiProvider.isKimiK2Point8PreviewModel(modelId) ||
      KimiProvider.isKimiK2Point7Model(modelId)
    ) {
      return { type: 'enabled', budgetTokens: 16_000 };
    }
    return { type: 'disabled' };
  }

  static resolveRegionFromBaseUrl(baseUrl: string): KimiRegion | undefined {
    const host = parseUrl(baseUrl)?.host;
    if (host === 'api.moonshot.ai') return 'global';
    return host === 'api.moonshot.cn' || host === 'api.kimi.com' ? 'china' : undefined;
  }

  private static servesCodingModelIds(baseUrl: string, region: KimiRegion): boolean {
    const url = parseUrl(baseUrl);
    if (url?.host === 'api.moonshot.ai' || url?.host === 'api.moonshot.cn') return false;
    return (
      region !== 'global' || (url?.host === 'api.kimi.com' && url.pathname.startsWith('/coding'))
    );
  }

  protected envApiKey(): string | undefined {
    return this.env.KIMI_API_KEY?.trim() || this.env.MOONSHOT_API_KEY?.trim();
  }

  private resolveEndpoint(sessionConfig?: ProviderSessionConfig) {
    const { kimiRegion, kimiBaseUrl } = getProviderConfig(this.env);
    const explicitRegion = sessionConfig?.region ?? kimiRegion;
    const region = explicitRegion ? resolveKimiRegion(explicitRegion) : this.defaultRegion;
    const baseUrl = normalizeBaseUrl(
      sessionConfig?.baseUrl || kimiBaseUrl || KimiProvider.getBaseUrlForRegion(region)
    );
    const servingRegion = explicitRegion
      ? region
      : (KimiProvider.resolveRegionFromBaseUrl(baseUrl) ?? region);
    return { baseUrl, region, servingRegion };
  }

  async getModels(): Promise<ModelInfo[]> {
    const apiKey = this.getApiKey();
    if (!apiKey) return [];
    const { baseUrl, servingRegion } = this.resolveEndpoint();
    const probeModelId = KimiProvider.resolveUpstreamModelId(
      KimiProvider.getModelIdForRegion(servingRegion),
      baseUrl,
      servingRegion
    );
    await this.verifyCredentials(
      {
        baseUrl,
        apiKey,
        model: probeModelId,
        thinking: { type: 'enabled', budget_tokens: 16_000 },
      },
      'Kimi'
    );
    const discovered = await this.listRemoteModels({ discoveryOnly: true }).catch(() => []);
    return this.forServingRegion(
      discovered.length ? discovered : this.mergeCuratedModels(KimiProvider.KNOWN_MODELS)
    );
  }

  async getUsage(): Promise<ProviderUsageResult> {
    if (this.resolveEndpoint().servingRegion === 'global') {
      return { supported: false, provider: this.id, reason: 'not_supported' };
    }
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error('Kimi API key is not configured.');
    const credentialsVersion = this.credentialsVersion;
    const url = `${normalizeBaseUrl(this.resolveModelListBaseUrl())}/usages`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
    } catch {
      throw new Error('Kimi usage request failed.');
    }
    if (!response.ok) {
      throw new Error(`Kimi usage request failed with status ${response.status}.`);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new Error('Kimi usage response was malformed.');
    }
    if (credentialsVersion !== this.credentialsVersion) {
      throw new Error('Kimi API key changed while reading the usage.');
    }
    return {
      supported: true,
      provider: this.id,
      windows: parseKimiUsageWindows(payload),
    };
  }

  setCuratedModels(models: CuratedModel[] | undefined): void {
    this.curatedModels = models;
  }

  isCuratedModelVisible(modelId: string): boolean {
    const discovered = this.discoveryCache.get(this.discoveryFingerprint());
    return !discovered?.length || discovered.some((model) => model.id === modelId);
  }

  getServedModels(): ModelInfo[] {
    return this.forServingRegion(KimiProvider.MODELS);
  }

  getCachedModels(): ModelInfo[] | null {
    const discovered = this.discoveryCache.get(this.discoveryFingerprint());
    if (discovered?.length) return this.forServingRegion(discovered);
    if (!this.curatedModels?.length) return null;
    return this.forServingRegion(this.mergeCuratedModels(KimiProvider.KNOWN_MODELS));
  }

  private static k2Point7Profile<T extends ModelInfo>(model: T): T {
    return {
      ...model,
      name: 'Kimi K2.7',
      contextWindow: KimiProvider.resolveContextWindow('kimi-k2.7-code'),
      thinkingModes: 'on',
      effortLevels: undefined,
      description: 'Kimi K2.7 · 256K context, fixed thinking',
    };
  }

  private forServingRegion(models: ModelInfo[]): ModelInfo[] {
    return models.map((model) =>
      !KimiProvider.isKimiK2Point7Model(model.id) &&
      KimiProvider.isKimiK2Point7Model(this.getRoutedModelId(model.id))
        ? KimiProvider.k2Point7Profile(model)
        : model
    );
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

  getDiscoveryEndpointFingerprint(discoveryBaseUrl?: string): string {
    const { kimiRegion, kimiBaseUrl } = getProviderConfig(this.env);
    const explicitBaseUrl = discoveryBaseUrl ?? kimiBaseUrl;
    return providerDiscoveryFingerprint({
      ...(explicitBaseUrl === undefined ? { region: kimiRegion ?? this.defaultRegion } : {}),
      baseUrl: this.resolveModelListBaseUrl(discoveryBaseUrl),
    });
  }

  private discoveryFingerprint(): string {
    return providerDiscoveryFingerprint({
      region: getProviderConfig(this.env).kimiRegion ?? this.defaultRegion,
      baseUrl: this.resolveModelListBaseUrl(),
      credentialKey: this.getApiKey(),
    });
  }

  async listRemoteModels(options: ListRemoteModelsOptions = {}): Promise<ModelInfo[]> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new Error('Kimi API key not configured. Set KIMI_API_KEY or MOONSHOT_API_KEY.');
    }
    const cacheable = options.baseUrl === undefined;
    const fingerprint = this.discoveryFingerprint();
    if (!options.force && cacheable) {
      const cached = this.discoveryCache.get(fingerprint);
      if (cached) return this.finishDiscoveredModels(cached, options);
    }
    const baseUrl = this.resolveModelListBaseUrl(options.baseUrl);
    const models = await fetchRemoteModelList({
      url: buildModelListUrl(baseUrl, 'openai-chat'),
      headers: { Authorization: `Bearer ${apiKey}` },
      fetchImpl: this.fetchImpl,
    });
    const knownModels = models
      .map((model) => this.toRemoteModelInfo(model))
      .filter((model): model is ModelInfo => model !== null);
    const discovered = Array.from(new Map(knownModels.map((model) => [model.id, model])).values());
    if (cacheable) {
      this.discoveryCache.set(fingerprint, discovered);
    }
    return this.finishDiscoveredModels(discovered, options);
  }

  private finishDiscoveredModels(
    discovered: ModelInfo[],
    options: ListRemoteModelsOptions
  ): ModelInfo[] {
    if (options.discoveryOnly || discovered.length) return discovered;
    return this.mergeCuratedModels(discovered);
  }

  ownsModel(modelId: string): boolean {
    return (
      KimiProvider.normalizeKimiModelId(modelId) === 'k3.1' ||
      KimiProvider.isDiscoveredKimiModelId(modelId)
    );
  }

  getModelForTier(_tier: ModelTier): string | undefined {
    return KimiProvider.DEFAULT_MODEL;
  }

  getRoutedModelId(modelId: string, sessionConfig?: ProviderSessionConfig): string {
    if (!this.ownsModel(modelId)) return modelId;
    const { baseUrl, region } = this.resolveEndpoint(sessionConfig);
    return KimiProvider.resolveUpstreamModelId(modelId, baseUrl, region);
  }

  getModelContextWindow(modelId: string, sessionConfig?: ProviderSessionConfig): number {
    return KimiProvider.resolveContextWindow(this.getRoutedModelId(modelId, sessionConfig));
  }

  getModelEffortLevels(
    modelId: string,
    sessionConfig?: ProviderSessionConfig
  ): ThinkingEffort[] | undefined {
    if (!this.ownsModel(modelId)) return undefined;
    const routed = this.getRoutedModelId(modelId, sessionConfig);
    const levels = KimiProvider.MODEL_EFFORT_LEVELS[routed];
    if (levels) return [...levels];
    return KimiProvider.isKimiK2Point7Model(routed) ? undefined : [...THINKING_EFFORTS];
  }

  getModelDefaultEffort(
    modelId: string,
    sessionConfig?: ProviderSessionConfig
  ): ThinkingEffort | undefined {
    if (!this.ownsModel(modelId)) return undefined;
    return KimiProvider.MODEL_DEFAULT_EFFORT[this.getRoutedModelId(modelId, sessionConfig)];
  }

  getModelThinkingMode(
    modelId: string,
    sessionConfig?: ProviderSessionConfig
  ): 'off' | 'on' | 'granular' | undefined {
    const routed = this.getRoutedModelId(modelId, sessionConfig);
    if (KimiProvider.isKimiK3Model(routed)) return 'granular';
    if (KimiProvider.isKimiK2Point8PreviewModel(routed)) return 'granular';
    if (KimiProvider.isKimiK2Point7Model(routed)) return 'on';
    if (
      this.ownsModel(modelId) &&
      !KimiProvider.hasOneMContextSuffix(modelId) &&
      KimiProvider.resolveContextWindow(routed) < 65_536
    ) {
      return 'off';
    }
    return undefined;
  }

  private static routeOf(modelId: string): KimiRoute | undefined {
    const id = KimiProvider.normalizeKimiModelId(modelId);
    const route = KIMI_ROUTES.get(id);
    if (route) {
      const isK3 = KimiProvider.isKimiK3Model(modelId);
      return isK3 || !KimiProvider.hasOneMContextSuffix(modelId) ? route : undefined;
    }
    if (id.startsWith('moonshot-k3-256k-')) return K3_256K;
    return id.startsWith('moonshot-k3-') && !KimiProvider.isCapacityTaggedModelId(modelId)
      ? K3
      : undefined;
  }

  private static canonicalizeModelId(modelId: string): string {
    return KimiProvider.routeOf(modelId)?.id ?? modelId;
  }

  private static resolveUpstreamModelId(
    modelId: string,
    baseUrl: string,
    region: KimiRegion
  ): string {
    const route = KimiProvider.routeOf(modelId);
    if (!route && KimiProvider.isDiscoveredKimiModelId(modelId)) return modelId;
    const { coding, platform } = route ?? K27;
    const upstream = KimiProvider.servesCodingModelIds(baseUrl, region) ? coding : platform;
    return route === K3 && KimiProvider.hasOneMContextSuffix(modelId)
      ? `${upstream}[1m]`
      : upstream;
  }

  static resolveContextWindow(modelId: string): number {
    const normalized = KimiProvider.normalizeKimiModelId(KimiProvider.canonicalizeModelId(modelId));
    if (normalized === 'k3-256k') return 262_144;
    if (
      normalized === 'kimi-for-coding' ||
      normalized === 'kimi-k3' ||
      normalized === 'kimi-k3.1-pro' ||
      normalized === 'kimi-k3.1-pro-highspeed' ||
      (KimiProvider.hasOneMContextSuffix(modelId) && KimiProvider.isDiscoveredKimiModelId(modelId))
    ) {
      return 1_048_576;
    }
    const capacityMatch = /-(8|32|128)k$/.exec(normalized);
    if (capacityMatch) return parseInt(capacityMatch[1], 10) * 1024;
    return 262_144;
  }

  buildSdkConfig(_modelId: string, sessionConfig?: ProviderSessionConfig): ProviderSdkConfig {
    const apiKey = sessionConfig?.apiKey || this.getApiKey();
    if (!apiKey) {
      throw new Error('Kimi API key not configured. Set KIMI_API_KEY or MOONSHOT_API_KEY.');
    }

    const { baseUrl, servingRegion } = this.resolveEndpoint(sessionConfig);
    if (baseUrl.endsWith('/v1')) {
      throw new Error(
        `Kimi base URL ${baseUrl} appears to be a Moonshot OpenAI-compatible /v1 endpoint. ` +
          'Use the Kimi Code Anthropic-compatible endpoint (e.g. https://api.moonshot.ai/anthropic) instead.'
      );
    }

    const routingModelId = KimiProvider.resolveUpstreamModelId(_modelId, baseUrl, servingRegion);
    const contextWindow = KimiProvider.resolveContextWindow(
      this.ownsModel(_modelId) ? routingModelId : _modelId
    );

    return {
      envVars: {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: apiKey,
        ANTHROPIC_MODEL: routingModelId,
        ANTHROPIC_DEFAULT_OPUS_MODEL: routingModelId,
        ANTHROPIC_DEFAULT_SONNET_MODEL: routingModelId,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: routingModelId,
        CLAUDE_CODE_SUBAGENT_MODEL: routingModelId,
        ENABLE_TOOL_SEARCH: 'false',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(contextWindow),
        API_TIMEOUT_MS: PROVIDER_REQUEST_TIMEOUT_MS,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
      isAnthropicCompatible: true,
      apiVersion: 'v1',
    };
  }

  translateModelIdForSdk(modelId: string): string {
    return KimiProvider.canonicalizeModelId(modelId);
  }

  getTitleGenerationModel(): string {
    return KimiProvider.DEFAULT_MODEL;
  }

  private resolveModelListBaseUrl(baseUrl?: string): string {
    const { kimiRegion, kimiBaseUrl } = getProviderConfig(this.env);
    const configuredBaseUrl = baseUrl ?? kimiBaseUrl;
    if (configuredBaseUrl) {
      const normalizedBaseUrl = normalizeBaseUrl(configuredBaseUrl).toLowerCase();
      if (normalizedBaseUrl === 'https://api.moonshot.cn/anthropic') {
        return 'https://api.moonshot.cn/v1';
      }
      for (const region of VALID_REGIONS) {
        if (
          normalizedBaseUrl === KimiProvider.getBaseUrlForRegion(region).toLowerCase() ||
          normalizedBaseUrl === KimiProvider.getOpenAiBaseUrlForRegion(region).toLowerCase()
        ) {
          return KimiProvider.getOpenAiBaseUrlForRegion(region);
        }
      }
      return configuredBaseUrl;
    }
    const region = kimiRegion ? resolveKimiRegion(kimiRegion) : this.defaultRegion;
    return KimiProvider.getOpenAiBaseUrlForRegion(region);
  }

  private toRemoteModelInfo(model: { id: string; name?: string }): ModelInfo | null {
    const normalized = KimiProvider.normalizeKimiModelId(model.id);
    const exactMatch = KimiProvider.KNOWN_MODELS.find((candidate) => {
      const identifiers = [
        candidate.id,
        ...(candidate.sdkModelIds ?? []),
        ...(candidate.providerAliases ?? []),
      ];
      return identifiers.some(
        (identifier) => KimiProvider.normalizeKimiModelId(identifier) === normalized
      );
    });
    const exactMatchLosesSuffix =
      exactMatch !== undefined &&
      KimiProvider.hasOneMContextSuffix(model.id) &&
      !KimiProvider.hasOneMContextSuffix(exactMatch.id);
    if (exactMatch && !exactMatchLosesSuffix)
      return !KimiProvider.isKimiK2Point7Model(exactMatch.id) &&
        KimiProvider.isKimiK2Point7Model(model.id)
        ? KimiProvider.k2Point7Profile(exactMatch)
        : exactMatch;
    let prefixMatch: { model: ModelInfo; length: number } | undefined;
    for (const candidate of KimiProvider.KNOWN_MODELS) {
      for (const rawPrefix of candidate.providerAliasPrefixes ?? []) {
        const prefix = KimiProvider.normalizeKimiModelId(rawPrefix);
        if (
          (normalized === prefix || normalized.startsWith(`${prefix}-`)) &&
          (!prefixMatch || prefix.length > prefixMatch.length)
        ) {
          prefixMatch = { model: candidate, length: prefix.length };
        }
      }
    }
    if (
      prefixMatch &&
      KimiProvider.isKimiK3Model(model.id) &&
      !KimiProvider.isCapacityTaggedModelId(model.id)
    ) {
      return prefixMatch.model;
    }
    if (KimiProvider.isDiscoveredKimiModelId(model.id)) {
      return {
        id: model.id,
        name: model.name ?? model.id,
        alias: model.id,
        family: 'kimi',
        provider: this.id,
        contextWindow: KimiProvider.resolveContextWindow(model.id),
        preferContextWindowMetadata: true,
        thinkingModes: KimiProvider.discoveredThinkingModesFor(model.id),
        description: `${model.name ?? model.id} via Kimi`,
        releaseDate: '',
        available: true,
      };
    }
    return null;
  }

  async shutdown(): Promise<void> {}
}
