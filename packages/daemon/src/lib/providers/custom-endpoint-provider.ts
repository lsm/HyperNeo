import { parseThinking, supportedThinking, thinkingBudget } from '@hyperneo/shared/thinking';
import type {
  ModelTier,
  Provider,
  ProviderAuthStatusInfo,
  ProviderCapabilities,
  ProviderSdkConfig,
  ProviderSessionConfig,
  ProviderUsageResult,
} from '@hyperneo/shared/provider';
import type { ModelInfo } from '@hyperneo/shared';
import {
  CUSTOM_ENDPOINT_TYPE_CAPABILITY_DEFAULTS,
  DEFAULT_CUSTOM_ENDPOINT_CAPABILITIES,
  resolveAutoCompactPercent,
  resolveCustomEndpointType,
  type CustomEndpointConfig,
  type CustomEndpointModel,
  type CustomEndpointModelCapabilities,
  type CustomEndpointType,
  type ThinkingEffort,
} from '@hyperneo/shared';
import {
  createOpenAIChatBridgeServer,
  type OpenAIChatBridgeConfig,
  type OpenAIChatBridgeServer,
} from './openai-chat-bridge/server.js';
import {
  createAnthropicMessagesBridgeServer,
  type AnthropicMessagesBridgeConfig,
  type AnthropicMessagesBridgeServer,
} from './anthropic-messages-bridge/server.js';
import { CommandCodeProvider } from './command-code-provider.ts';
import { DEFAULT_PROBE_TIMEOUT_MS, normalizeBaseUrlForProbe } from './shared/credential-probe.js';
import { applyRecordedFailureToAuthStatus } from './provider-failure-store.js';
import { autoCompactReserveTokens } from '../agent/context-tracker.js';
import {
  createOllamaNativeBridgeServer,
  type OllamaNativeBridgeConfig,
  type OllamaNativeBridgeServer,
} from './ollama-native-bridge/server.js';
import {
  createHttpWsServer,
  type ServerOptions,
  type ServerHandle,
} from '../runtime-server/index.js';
import { PROVIDER_REQUEST_TIMEOUT_MS } from './shared/request-timeout.ts';
import { sendJsonError } from './shared/json-error-response.js';

let readDesktopObservationCollapse = () => false;

export function configureDesktopObservationCollapse(read: () => boolean) {
  readDesktopObservationCollapse = read;
}

export const CUSTOM_ENDPOINT_PROVIDER_PREFIX = 'custom:';

export function customProviderIdFor(endpointId: string): string {
  return `${CUSTOM_ENDPOINT_PROVIDER_PREFIX}${endpointId}`;
}

export function isCustomEndpointProviderId(providerId: string): boolean {
  return providerId.startsWith(CUSTOM_ENDPOINT_PROVIDER_PREFIX);
}

type SessionThinking =
  { type: 'enabled'; budget_tokens: number } | { type: 'disabled' } | undefined;

interface CustomEndpointBridge {
  port: number;
  stop(): void;
  setSessionThinkingConfig?(sessionId: string, thinking: SessionThinking): void;
}

interface CustomEndpointBridgeEntry {
  modelId: string;
  ready: Promise<void>;
  bridge?: CustomEndpointBridge;
}

export interface CustomEndpointProviderOptions {
  bridgeFetchImpl?: typeof fetch;
  bridgeFactories?: {
    'openai-chat'?: (
      config: OpenAIChatBridgeConfig
    ) => OpenAIChatBridgeServer | Promise<OpenAIChatBridgeServer>;
    'anthropic-messages'?: (
      config: AnthropicMessagesBridgeConfig
    ) => AnthropicMessagesBridgeServer | Promise<AnthropicMessagesBridgeServer>;
    'ollama-native'?: (
      config: OllamaNativeBridgeConfig
    ) => OllamaNativeBridgeServer | Promise<OllamaNativeBridgeServer>;
  };
  bridgeFactory?: (
    config: OpenAIChatBridgeConfig
  ) => OpenAIChatBridgeServer | Promise<OpenAIChatBridgeServer>;
}

export function resolveModelCapabilities(
  model: CustomEndpointModel,
  type: CustomEndpointType = 'openai-chat'
): CustomEndpointModelCapabilities {
  return {
    ...DEFAULT_CUSTOM_ENDPOINT_CAPABILITIES,
    ...CUSTOM_ENDPOINT_TYPE_CAPABILITY_DEFAULTS[type],
    ...model.capabilities,
  };
}

function modelDisplayName(model: CustomEndpointModel): string {
  return model.name ?? model.id;
}

function providerModelStringFor(model: CustomEndpointModel): string {
  return model.providerModelId ?? model.id;
}

function autoCompactWindowForModel(
  providerId: string,
  caps: CustomEndpointModelCapabilities
): number | undefined {
  if (!Number.isFinite(caps.maxContextTokens) || caps.maxContextTokens <= 0) {
    return undefined;
  }
  if (typeof caps.autoCompactPercent === 'number' && Number.isFinite(caps.autoCompactPercent)) {
    return (
      Math.floor(
        (caps.maxContextTokens * resolveAutoCompactPercent(caps.autoCompactPercent)) / 100
      ) + autoCompactReserveTokens(providerId)
    );
  }
  return caps.maxContextTokens;
}

function validateConfig(config: CustomEndpointConfig): void {
  if (!config.id) throw new Error('CustomEndpointProvider: endpoint id is required');
  if (!config.baseUrl) throw new Error(`CustomEndpointProvider[${config.id}]: baseUrl is required`);
  if (!config.models?.length)
    throw new Error(`CustomEndpointProvider[${config.id}]: at least one model is required`);
}

export class CustomEndpointProvider implements Provider {
  readonly id: string;
  private config: CustomEndpointConfig;
  private readonly options: CustomEndpointProviderOptions;
  private bridges = new Map<string, CustomEndpointBridgeEntry>();
  private shutdownStarted = false;
  private useExtraCredits = false;

  constructor(config: CustomEndpointConfig, options: CustomEndpointProviderOptions = {}) {
    validateConfig(config);
    this.config = config;
    this.options = options;
    this.id = customProviderIdFor(config.id);
  }

  get displayName(): string {
    return this.config.name || this.config.id;
  }

  get capabilities(): ProviderCapabilities {
    return this.aggregateCapabilities(this.config.models);
  }

  private get type(): CustomEndpointType {
    return resolveCustomEndpointType(this.config);
  }

  reconfigure(config: CustomEndpointConfig): void {
    validateConfig(config);
    this.config = config;
    const modelIds = new Set(config.models.map((model) => model.id));
    for (const [key, entry] of this.bridges) {
      if (modelIds.has(entry.modelId)) continue;
      this.bridges.delete(key);
      entry.bridge?.stop();
    }
  }

  private aggregateCapabilities(models: CustomEndpointModel[]): ProviderCapabilities {
    let streaming = false;
    let extendedThinking = false;
    let functionCalling = false;
    let vision = false;
    let maxContextWindow = 0;
    for (const model of models) {
      const caps = resolveModelCapabilities(model, this.type);
      streaming = streaming || caps.streaming;
      extendedThinking = extendedThinking || caps.thinking;
      functionCalling = functionCalling || caps.toolUse;
      vision = vision || caps.vision;
      if (caps.maxContextTokens > maxContextWindow) maxContextWindow = caps.maxContextTokens;
    }
    return {
      streaming,
      extendedThinking,
      thinkingModes: extendedThinking ? 'on' : 'off',
      maxContextWindow: maxContextWindow || DEFAULT_CUSTOM_ENDPOINT_CAPABILITIES.maxContextTokens,
      functionCalling,
      vision,
    };
  }

  get collapseDesktopObservations(): boolean {
    return this.type !== 'ollama-native' && readDesktopObservationCollapse();
  }

  async isAvailable(): Promise<boolean> {
    return Boolean(this.config.baseUrl);
  }

  setUseExtraCredits(use: boolean): void {
    this.useExtraCredits = use;
  }

  usesExtraCredits(): boolean {
    return this.useExtraCredits;
  }

  async getUsage(): Promise<ProviderUsageResult> {
    const { apiKey, baseUrl } = this.config;
    if (!apiKey || new URL(baseUrl).origin !== new URL(CommandCodeProvider.BASE_URL).origin) {
      return { supported: false, provider: this.id, reason: 'not_supported' };
    }
    const commandCode = new CommandCodeProvider({}, this.options.bridgeFetchImpl);
    commandCode.setCredentials({ type: 'api_key', apiKey });
    commandCode.setUseExtraCredits(this.useExtraCredits);
    return { ...(await commandCode.getUsage()), provider: this.id };
  }

  private async probeEndpoint(): Promise<void> {
    const fetchImpl = this.options.bridgeFetchImpl ?? fetch;
    const baseUrl = normalizeBaseUrlForProbe(this.config.baseUrl);
    const probePath =
      this.type === 'ollama-native'
        ? '/api/tags'
        : this.type === 'anthropic-messages'
          ? '/v1/models'
          : '/models';
    const url = `${baseUrl}${probePath}`;

    const headers: Record<string, string> = {};
    if (this.config.apiKey) {
      if (this.type === 'anthropic-messages') {
        headers['x-api-key'] = this.config.apiKey;
      }
      headers.authorization = `Bearer ${this.config.apiKey}`;
    }
    if (this.config.headers) Object.assign(headers, this.config.headers);

    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(DEFAULT_PROBE_TIMEOUT_MS),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new Error(
          `Custom endpoint '${this.config.id}' probe timed out after ${DEFAULT_PROBE_TIMEOUT_MS}ms`
        );
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Custom endpoint '${this.config.id}' probe failed: ${detail}`);
    }

    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `Custom endpoint '${this.config.id}' API key rejected (HTTP ${response.status})`
      );
    }
    if (!response.ok) {
      throw new Error(`Custom endpoint '${this.config.id}' probe failed (HTTP ${response.status})`);
    }
  }

  async getModels(): Promise<ModelInfo[]> {
    await this.probeEndpoint();
    this.prewarmBridges();
    return this.config.models.map((model) => this.toModelInfo(model));
  }

  prewarmBridges(): void {
    const defaultModelId = this.getModelForTier('default');
    if (defaultModelId) {
      void this.ensureBridgeStarted(defaultModelId).catch(() => {});
    }
  }

  getCachedModels(): ModelInfo[] | null {
    return this.config.models.map((model) => this.toModelInfo(model));
  }

  ownsModel(modelId: string): boolean {
    return this.config.models.some((m) => m.id === modelId);
  }

  getModelForTier(_tier: ModelTier): string | undefined {
    if (this.config.defaultModelId) {
      const match = this.config.models.find((m) => m.id === this.config.defaultModelId);
      if (match) return match.id;
    }
    return this.config.models[0]?.id;
  }

  buildSdkConfig(modelId: string, sessionConfig?: ProviderSessionConfig): ProviderSdkConfig {
    const {
      key,
      params: { model, caps },
    } = this.bridgeParamsFor(modelId, sessionConfig);
    const bridge = this.bridges.get(key)?.bridge;
    if (!bridge) {
      throw new Error(
        `CustomEndpointProvider[${this.config.id}]: bridge not started. ` +
          'Await ensureBridgeStarted() before calling buildSdkConfig().'
      );
    }
    const upstreamModel = providerModelStringFor(model);
    const autoCompactWindow = autoCompactWindowForModel(this.id, caps);
    return {
      envVars: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${bridge.port}`,
        ANTHROPIC_AUTH_TOKEN: `custom-endpoint:${sessionConfig?.sessionId ?? 'default'}`,
        ANTHROPIC_API_KEY: '',
        API_TIMEOUT_MS: PROVIDER_REQUEST_TIMEOUT_MS,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_MAX_RETRIES: '6',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: upstreamModel,
        ANTHROPIC_DEFAULT_SONNET_MODEL: upstreamModel,
        ANTHROPIC_DEFAULT_OPUS_MODEL: upstreamModel,
        ...(autoCompactWindow !== undefined
          ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(autoCompactWindow) }
          : {}),
      },
      isAnthropicCompatible: true,
      apiVersion: 'v1',
    };
  }

  translateModelIdForSdk(_modelId: string): string {
    return 'default';
  }

  getModelThinkingMode(modelId: string): 'off' | 'on' | 'granular' | undefined {
    const model = this.config.models.find((m) => m.id === modelId);
    if (!model) return undefined;
    const caps = resolveModelCapabilities(model, this.type);
    if (!caps.thinking) return 'off';
    return this.namedEffortModel(modelId) ? 'granular' : 'on';
  }

  getModelEffortLevels(modelId: string): ThinkingEffort[] | undefined {
    return this.namedEffortModel(modelId)
      ? [...supportedThinking({ namedEffort: true })]
      : undefined;
  }

  private namedEffortModel(modelId: string): boolean {
    const model = this.config.models.find((m) => m.id === modelId);
    return (
      this.type === 'anthropic-messages' &&
      model !== undefined &&
      resolveModelCapabilities(model, this.type).namedEffort === true
    );
  }

  setSessionThinkingConfig(sessionId: string, thinkingLevel: string | undefined): void {
    const level = parseThinking(thinkingLevel);
    const tokens = level === undefined ? undefined : thinkingBudget(level);
    const thinking =
      tokens !== undefined
        ? ({ type: 'enabled' as const, budget_tokens: tokens } as const)
        : level === 'off' && this.type === 'anthropic-messages'
          ? { type: 'disabled' as const }
          : undefined;
    for (const { bridge } of this.bridges.values()) {
      bridge?.setSessionThinkingConfig?.(sessionId, thinking);
    }
  }

  async getAuthStatus(): Promise<ProviderAuthStatusInfo> {
    return applyRecordedFailureToAuthStatus(this.id, {
      isAuthenticated: true,
      method: 'api_key',
    });
  }

  async shutdown(): Promise<void> {
    this.shutdownStarted = true;
    for (const { bridge } of this.bridges.values()) bridge?.stop();
    this.bridges.clear();
  }

  getConfig(): CustomEndpointConfig {
    return this.config;
  }

  getType(): CustomEndpointType {
    return this.type;
  }

  private bridgeParamsFor(
    modelId: string,
    sessionConfig?: ProviderSessionConfig
  ): {
    key: string;
    params: {
      baseUrl: string;
      apiKey?: string;
      caps: CustomEndpointModelCapabilities;
      model: CustomEndpointModel;
    };
  } {
    const model =
      this.config.models.find((m) => m.id === modelId) ??
      this.config.models.find((m) => m.id === this.config.defaultModelId) ??
      this.config.models[0];
    if (!model) {
      throw new Error(
        `Custom endpoint '${this.config.id}' has no models; cannot build SDK config for '${modelId}'`
      );
    }
    const caps = resolveModelCapabilities(model, this.type);
    const baseUrl = sessionConfig?.baseUrl || this.config.baseUrl;
    const apiKey = sessionConfig?.apiKey ?? this.config.apiKey;
    const params = { baseUrl, apiKey, caps, model };
    return {
      key: JSON.stringify([
        model.id,
        sessionConfig?.baseUrl || null,
        sessionConfig?.apiKey ?? null,
      ]),
      params,
    };
  }

  async ensureBridgeStarted(modelId: string, sessionConfig?: ProviderSessionConfig): Promise<void> {
    if (this.shutdownStarted) return;
    const { key, params } = this.bridgeParamsFor(modelId, sessionConfig);
    const existing = this.bridges.get(key);
    if (existing) return existing.ready;
    const selectedModelId = params.model.id;
    const ready = this.startBridge(selectedModelId, sessionConfig).then(
      (bridge) => {
        if (this.bridges.get(key) === entry) entry.bridge = bridge;
        else bridge.stop();
      },
      (error) => {
        if (this.bridges.get(key) === entry) this.bridges.delete(key);
        throw error;
      }
    );
    const entry: CustomEndpointBridgeEntry = { modelId: selectedModelId, ready };
    this.bridges.set(key, entry);
    return ready;
  }

  private async startBridge(
    modelId: string,
    { baseUrl, apiKey }: ProviderSessionConfig = {}
  ): Promise<CustomEndpointBridge> {
    const sessionConfig = { baseUrl, apiKey };
    let server: Promise<ServerHandle> | undefined;
    let handler: ServerOptions['fetch'];
    const thinking = new Map<string, SessionThinking>();
    let activeBridge: CustomEndpointBridge | undefined;
    let config: CustomEndpointConfig | undefined = this.config;
    let bridge: Promise<CustomEndpointBridge>;
    const listen = (options: ServerOptions): Promise<ServerHandle> => {
      handler = options.fetch;
      server ??= createHttpWsServer({
        ...options,
        fetch: async (request, upgrade, client) => {
          if (this.config !== config) {
            const nextConfig = this.config;
            const refresh = Promise.resolve(
              this.createBridgeForType(this.bridgeParamsFor(modelId, sessionConfig).params, listen)
            ).then((next) => {
              for (const [id, level] of thinking) next.setSessionThinkingConfig?.(id, level);
              if (bridge === refresh) activeBridge = next;
              return next;
            });
            bridge = refresh;
            config = nextConfig;
          }
          const fetch = handler;
          const ready = bridge;
          try {
            await ready;
          } catch {
            if (bridge === ready) config = undefined;
            return sendJsonError(502, 'api_error', 'Failed to refresh custom endpoint bridge');
          }
          return fetch(request, upgrade, client);
        },
      });
      return server;
    };

    bridge = Promise.resolve(
      this.createBridgeForType(this.bridgeParamsFor(modelId, sessionConfig).params, listen)
    );
    const initial = await bridge;
    activeBridge ??= initial;
    const listener = await server;
    return {
      port: initial.port,
      stop: listener ? () => listener.stop(true) : initial.stop,
      setSessionThinkingConfig: (id, level) => {
        if (level === undefined) thinking.delete(id);
        else thinking.set(id, level);
        activeBridge?.setSessionThinkingConfig?.(id, level);
      },
    };
  }

  private createBridgeForType(
    params: {
      baseUrl: string;
      apiKey?: string;
      caps: CustomEndpointModelCapabilities;
      model: CustomEndpointModel;
    },
    listen: typeof createHttpWsServer
  ): CustomEndpointBridge | Promise<CustomEndpointBridge> {
    const { baseUrl, apiKey, caps } = params;
    const fetchImpl = this.options.bridgeFetchImpl;
    switch (this.type) {
      case 'anthropic-messages': {
        const factory =
          this.options.bridgeFactories?.['anthropic-messages'] ??
          ((config) => createAnthropicMessagesBridgeServer(config, listen));
        return factory({
          baseUrl,
          apiKey,
          headers: this.config.headers,
          thinkingSupported: caps.thinking,
          disableThinkingWithChatTemplate: this.config.llamaCppThinkingOff,
          namedEffort: caps.namedEffort === true,
          collapseDesktopObservations: () => this.collapseDesktopObservations,
          ...(fetchImpl ? { fetchImpl } : {}),
        });
      }
      case 'ollama-native': {
        const factory =
          this.options.bridgeFactories?.['ollama-native'] ??
          ((config) => createOllamaNativeBridgeServer(config, listen));
        return factory({
          baseUrl,
          apiKey,
          headers: this.config.headers,
          toolUseSupported: caps.toolUse,
          modelContextWindow: caps.maxContextTokens,
          hostname: '127.0.0.1',
          ...(fetchImpl ? { fetchImpl } : {}),
        });
      }
      case 'openai-chat':
      default: {
        const factory =
          this.options.bridgeFactories?.['openai-chat'] ??
          this.options.bridgeFactory ??
          ((config) => createOpenAIChatBridgeServer(config, listen));
        return factory({
          baseUrl,
          apiKey,
          headers: this.config.headers,
          toolUseSupported: caps.toolUse,
          visionSupported: caps.vision,
          collapseDesktopObservations: () => this.collapseDesktopObservations,
          thinkingSupported: caps.thinking,
          streamUsageSupported: caps.streamUsage,
          modelContextWindow: caps.maxContextTokens,
          ...(caps.chatTemplateKwargs ? { chatTemplateKwargs: caps.chatTemplateKwargs } : {}),
          ...(caps.thinkingOffEffort ? { thinkingOffEffort: caps.thinkingOffEffort } : {}),
          ...(fetchImpl ? { fetchImpl } : {}),
        });
      }
    }
  }

  private toModelInfo(model: CustomEndpointModel): ModelInfo {
    const caps = resolveModelCapabilities(model, this.type);
    return {
      id: model.id,
      name: modelDisplayName(model),
      alias: model.id,
      family: this.config.id,
      provider: this.id,
      contextWindow: caps.maxContextTokens,
      autoCompactPercent: caps.autoCompactPercent,
      description: `Custom endpoint ${this.displayName}`,
      releaseDate: '',
      available: true,
    };
  }
}
