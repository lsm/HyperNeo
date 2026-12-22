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
  ProviderUsageResult,
} from '@hyperneo/shared/provider';
import { z } from 'zod';
import {
  createOpenAIChatBridgeServer,
  type OpenAIChatBridgeConfig,
  type OpenAIChatBridgeServer,
} from './openai-chat-bridge/server.js';
import { applyRecordedFailureToAuthStatus } from './provider-failure-store.js';
import { probeAnthropicCompatCredentials } from './shared/credential-probe.js';
import { PROVIDER_DISCOVERY_CACHE_TTL_MS } from './shared/discovery-cache.js';
import { PROVIDER_REQUEST_TIMEOUT_MS } from './shared/request-timeout.ts';
import { sessionThinkingForLevel } from './shared/session-thinking.ts';
import { fetchUsageJson } from './shared/usage-request.ts';
import { commandCodeUsage } from './command-code-usage.ts';

type Wire = 'anthropic-messages' | 'openai-chat';
type CatalogEntry = { id: string; name: string; contextWindow: number; wire: Wire };
type Bridge = { ready: Promise<void>; server?: OpenAIChatBridgeServer };

export interface CommandCodeProviderOptions {
  bridgeFactory?: (
    config: OpenAIChatBridgeConfig
  ) => OpenAIChatBridgeServer | Promise<OpenAIChatBridgeServer>;
}

const DEFAULT_CONTEXT_WINDOW = 200_000;
const MODEL_LIST_TIMEOUT_MS = 10_000;
const MODEL_LIST_RETRY_MS = 60_000;

const ModelListSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().optional(),
      context_length: z.number().int().positive().optional(),
      supported_endpoints: z.array(z.string()),
    })
  ),
});

const FALLBACK_CATALOG: readonly CatalogEntry[] = [
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    contextWindow: 1_000_000,
    wire: 'anthropic-messages',
  },
  {
    id: 'deepseek/deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    contextWindow: 1_000_000,
    wire: 'anthropic-messages',
  },
  {
    id: 'moonshotai/Kimi-K3',
    name: 'Kimi K3',
    contextWindow: 1_000_000,
    wire: 'anthropic-messages',
  },
  { id: 'zai-org/GLM-5.4', name: 'GLM-5.4', contextWindow: 1_000_000, wire: 'openai-chat' },
];

function catalogFrom(payload: unknown): CatalogEntry[] {
  return ModelListSchema.parse(payload).data.flatMap((model) => {
    const wire = model.supported_endpoints.includes('/messages')
      ? 'anthropic-messages'
      : model.supported_endpoints.includes('/chat/completions')
        ? 'openai-chat'
        : null;
    if (!wire) return [];
    return [
      {
        id: model.id,
        name: model.name ?? model.id,
        contextWindow: model.context_length ?? DEFAULT_CONTEXT_WINDOW,
        wire,
      },
    ];
  });
}

function toModelInfo(entry: CatalogEntry): ModelInfo {
  return {
    id: entry.id,
    name: entry.name,
    alias: `command-code-${entry.id}`,
    family: 'command-code',
    provider: 'command-code',
    contextWindow: entry.contextWindow,
    preferContextWindowMetadata: true,
    thinkingModes: 'granular',
    description: `${entry.name} via Command Code`,
    releaseDate: '',
    available: true,
  };
}

export class CommandCodeProvider implements Provider {
  readonly id = 'command-code';
  readonly displayName = 'Command Code';

  readonly capabilities: ProviderCapabilities = {
    streaming: true,
    extendedThinking: true,
    thinkingModes: 'granular',
    maxContextWindow: 1_000_000,
    functionCalling: true,
    vision: true,
  };

  static readonly BASE_URL = 'https://api.commandcode.ai/provider';
  static readonly MODEL_LIST_URL = `${CommandCodeProvider.BASE_URL}/v1/models`;
  static readonly USAGE_URL = 'https://api.commandcode.ai/v1/billing/credits';
  static readonly SUBSCRIPTION_URL = 'https://api.commandcode.ai/v1/billing/subscriptions';
  static readonly SESSION_TOKEN_PREFIX = 'command-code';
  static readonly DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash';
  private static readonly DAEMON_SESSION_ID = 'hyperneo-daemon';

  private credentials: ProviderCredentials | null = null;
  private useExtraCredits = false;
  private credentialSignature: string | undefined;
  private credentialsVersion = 0;
  private verified: { apiKey: string; at: number } | null = null;
  private catalog: { at: number; entries: CatalogEntry[] } | null = null;
  private listFailedAt = 0;
  private readonly bridges = new Map<string, Bridge>();
  private shutdownStarted = false;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly options: CommandCodeProviderOptions = {}
  ) {}

  static sessionHeaders(sessionId?: string): Record<string, string> {
    return {
      'CommandCode-Session-Id': sessionId?.trim() || CommandCodeProvider.DAEMON_SESSION_ID,
    };
  }

  setUseExtraCredits(use: boolean): void {
    this.useExtraCredits = use;
  }

  usesExtraCredits(): boolean {
    return this.useExtraCredits;
  }

  setCredentials(credentials: ProviderCredentials): void {
    const signature = JSON.stringify(credentials);
    if (signature !== this.credentialSignature) {
      this.credentialsVersion++;
      this.stopBridges();
      this.clearModelCache();
    }
    this.credentialSignature = signature;
    this.credentials = credentials;
  }

  getCredentials(): ProviderCredentials | null {
    return this.credentials;
  }

  clearModelCache(): void {
    this.catalog = null;
    this.verified = null;
    this.listFailedAt = 0;
  }

  getApiKey(): string | undefined {
    return (
      this.env.COMMAND_CODE_API_KEY ||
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
      error: apiKey ? undefined : 'Set COMMAND_CODE_API_KEY to enable Command Code models.',
    });
  }

  async getUsage(): Promise<ProviderUsageResult> {
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error('Command Code API key not configured');
    const credentialsVersion = this.credentialsVersion;
    const read = (url: string) =>
      fetchUsageJson({
        url,
        headers: { Authorization: `Bearer ${apiKey}`, ...CommandCodeProvider.sessionHeaders() },
        providerName: 'Command Code',
        fetchImpl: this.fetchImpl,
      });
    const [payload, subscription] = await Promise.all([
      read(CommandCodeProvider.USAGE_URL),
      read(CommandCodeProvider.SUBSCRIPTION_URL).catch(() => null),
    ]);
    if (credentialsVersion !== this.credentialsVersion) {
      throw new Error('Command Code API key changed while reading the usage.');
    }
    if (payload === null) {
      return { supported: false, provider: this.id, reason: 'not_supported' };
    }
    return {
      supported: true,
      provider: this.id,
      ...commandCodeUsage(payload, subscription, this.useExtraCredits),
    };
  }

  private probeModel(): string {
    const direct = this.entries().filter((entry) => entry.wire === 'anthropic-messages');
    return (
      direct.find((entry) => entry.id === CommandCodeProvider.DEFAULT_MODEL)?.id ??
      direct[0]?.id ??
      CommandCodeProvider.DEFAULT_MODEL
    );
  }

  private async refreshCatalog(): Promise<void> {
    if (Date.now() - this.listFailedAt < MODEL_LIST_RETRY_MS) return;
    await this.loadCatalog().catch(() => {
      this.listFailedAt = Date.now();
    });
  }

  private async verifyCredentials(apiKey: string): Promise<void> {
    const verified = this.verified;
    if (verified?.apiKey === apiKey && Date.now() - verified.at < PROVIDER_DISCOVERY_CACHE_TTL_MS) {
      return;
    }
    await probeAnthropicCompatCredentials({
      baseUrl: CommandCodeProvider.BASE_URL,
      apiKey,
      model: this.probeModel(),
      acceptUnknownModel: true,
      providerName: this.displayName,
      headers: CommandCodeProvider.sessionHeaders(),
      fetchImpl: this.fetchImpl,
    });
    this.verified = { apiKey, at: Date.now() };
  }

  async getModels(): Promise<ModelInfo[]> {
    const apiKey = this.getApiKey();
    if (!apiKey) return [];
    await this.refreshCatalog();
    await this.verifyCredentials(apiKey);
    return this.entries().map(toModelInfo);
  }

  async listRemoteModels(options: ListRemoteModelsOptions = {}): Promise<ModelInfo[]> {
    const models = await this.loadCatalog(options.force);
    const apiKey = this.getApiKey();
    if (apiKey) await this.verifyCredentials(apiKey);
    return models;
  }

  private async loadCatalog(force = false): Promise<ModelInfo[]> {
    const cached = this.catalog;
    if (!force && cached && Date.now() - cached.at < PROVIDER_DISCOVERY_CACHE_TTL_MS) {
      return cached.entries.map(toModelInfo);
    }
    const response = await this.fetchImpl(CommandCodeProvider.MODEL_LIST_URL, {
      headers: CommandCodeProvider.sessionHeaders(),
      signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Command Code model list failed (HTTP ${response.status})`);
    const entries = catalogFrom(await response.json());
    this.catalog = { at: Date.now(), entries };
    return entries.map(toModelInfo);
  }

  private entries(): readonly CatalogEntry[] {
    return this.catalog?.entries ?? FALLBACK_CATALOG;
  }

  private entryFor(modelId: string): CatalogEntry {
    const entry = this.entries().find(({ id }) => id === modelId);
    if (entry) return entry;
    throw new Error(
      this.catalog
        ? `Command Code does not offer the model '${modelId}'.`
        : `Command Code's model list could not be read, so '${modelId}' cannot be started yet.`
    );
  }

  ownsModel(modelId: string): boolean {
    return this.entries().some((entry) => entry.id === modelId);
  }

  getModelForTier(_tier: ModelTier): string | undefined {
    return CommandCodeProvider.DEFAULT_MODEL;
  }

  getTitleGenerationModel(): string {
    return CommandCodeProvider.DEFAULT_MODEL;
  }

  private bridgeKey(modelId: string, sessionConfig?: ProviderSessionConfig): string {
    return JSON.stringify([
      modelId,
      sessionConfig?.apiKey || this.getApiKey(),
      sessionConfig?.baseUrl || CommandCodeProvider.BASE_URL,
    ]);
  }

  async ensureBridgeStarted(modelId: string, sessionConfig?: ProviderSessionConfig): Promise<void> {
    if (!this.catalog) await this.refreshCatalog();
    const model = this.entryFor(modelId);
    if (model.wire === 'anthropic-messages') return;
    const key = this.bridgeKey(modelId, sessionConfig);
    let bridge = this.bridges.get(key);
    if (!bridge) {
      bridge = { ready: Promise.resolve() };
      bridge.ready = this.startBridge(key, bridge, model, sessionConfig);
      this.bridges.set(key, bridge);
    }
    await bridge.ready;
  }

  private async startBridge(
    key: string,
    bridge: Bridge,
    model: CatalogEntry,
    sessionConfig?: ProviderSessionConfig
  ): Promise<void> {
    const apiKey = sessionConfig?.apiKey || this.getApiKey();
    try {
      const server = await (this.options.bridgeFactory ?? createOpenAIChatBridgeServer)({
        baseUrl: `${sessionConfig?.baseUrl || CommandCodeProvider.BASE_URL}/v1`,
        ...(apiKey ? { apiKey } : {}),
        sessionTokenPrefix: CommandCodeProvider.SESSION_TOKEN_PREFIX,
        sessionHeaders: (sessionId) => CommandCodeProvider.sessionHeaders(sessionId),
        toolUseSupported: true,
        visionSupported: true,
        thinkingSupported: true,
        modelContextWindow: model.contextWindow,
      });
      if (this.shutdownStarted || this.bridges.get(key) !== bridge) {
        server.stop();
        throw new Error('Command Code credentials changed while the bridge was starting');
      }
      bridge.server = server;
    } catch (error) {
      if (this.bridges.get(key) === bridge) this.bridges.delete(key);
      throw error;
    }
  }

  buildSdkConfig(modelId: string, sessionConfig?: ProviderSessionConfig): ProviderSdkConfig {
    const apiKey = sessionConfig?.apiKey || this.getApiKey();
    if (!apiKey) throw new Error('Command Code API key not configured');
    const model = this.entryFor(modelId);
    return {
      envVars: {
        ...this.routeFor(model, apiKey, sessionConfig),
        ANTHROPIC_API_KEY: '',
        API_TIMEOUT_MS: PROVIDER_REQUEST_TIMEOUT_MS,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(model.contextWindow),
        ANTHROPIC_DEFAULT_HAIKU_MODEL: modelId,
        ANTHROPIC_DEFAULT_SONNET_MODEL: modelId,
        ANTHROPIC_DEFAULT_OPUS_MODEL: modelId,
      },
      isAnthropicCompatible: true,
      apiVersion: 'v1',
    };
  }

  private routeFor(
    model: CatalogEntry,
    apiKey: string,
    sessionConfig?: ProviderSessionConfig
  ): Record<string, string> {
    if (model.wire === 'anthropic-messages') {
      return {
        ANTHROPIC_BASE_URL: sessionConfig?.baseUrl || CommandCodeProvider.BASE_URL,
        ANTHROPIC_AUTH_TOKEN: apiKey,
        ANTHROPIC_CUSTOM_HEADERS: Object.entries(
          CommandCodeProvider.sessionHeaders(sessionConfig?.sessionId)
        )
          .map(([name, value]) => `${name}: ${value}`)
          .join('\n'),
      };
    }
    const server = this.bridges.get(this.bridgeKey(model.id, sessionConfig))?.server;
    if (!server) {
      throw new Error(
        `Command Code bridge not started for model '${model.id}'. ` +
          'Await ensureBridgeStarted() before calling buildSdkConfig().'
      );
    }
    const sessionId = sessionConfig?.sessionId?.trim() || CommandCodeProvider.DAEMON_SESSION_ID;
    return {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
      ANTHROPIC_AUTH_TOKEN: `${CommandCodeProvider.SESSION_TOKEN_PREFIX}:${sessionId}`,
    };
  }

  translateModelIdForSdk(_modelId: string): string {
    return 'default';
  }

  setSessionThinkingConfig(sessionId: string, thinkingLevel: string | undefined): void {
    const thinking = sessionThinkingForLevel(thinkingLevel);
    for (const { server } of this.bridges.values())
      server?.setSessionThinkingConfig?.(sessionId, thinking);
  }

  private stopBridges(): void {
    const servers = [...this.bridges.values()].map(({ server }) => server);
    this.bridges.clear();
    for (const server of servers) server?.stop();
  }

  async shutdown(): Promise<void> {
    this.shutdownStarted = true;
    this.stopBridges();
  }
}
