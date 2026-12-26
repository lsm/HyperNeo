import type { ModelInfo } from '@hyperneo/shared';
import type {
  ProviderAuthStatusInfo,
  ProviderCredentials,
  ProviderUsageResult,
} from '@hyperneo/shared/provider';
import { applyRecordedFailureToAuthStatus } from '../provider-failure-store.js';
import {
  type AnthropicCompatProbeOptions,
  CredentialProbeCache,
  probeAnthropicCompatCredentials,
} from './credential-probe.js';
import { providerDiscoveryFingerprint, ProviderDiscoveryCache } from './discovery-cache.js';
import { fetchRemoteModelList, type RemoteModel } from './model-list.js';
import { fetchUsageJson } from './usage-request.ts';

type UsageReading = Omit<
  Extract<ProviderUsageResult, { supported: true }>,
  'supported' | 'provider'
>;

interface ModelDiscovery {
  url: string;
  headers?: Record<string, string>;
  force?: boolean;
  skipCache?: boolean;
  rejectStale?: boolean;
  toModels: (remote: RemoteModel[]) => ModelInfo[];
  finishFresh?: (models: ModelInfo[]) => ModelInfo[];
}

export abstract class ApiKeyProvider {
  abstract readonly id: string;
  abstract readonly displayName: string;
  protected abstract readonly missingKeyMessage: string;

  protected credentials: ProviderCredentials | null = null;
  protected credentialsVersion = 0;
  private credentialSignature: string | undefined;
  private readonly probes = new CredentialProbeCache();
  protected readonly discoveryCache = new ProviderDiscoveryCache();
  protected readonly modelListUrl?: string;

  constructor(
    protected readonly env: NodeJS.ProcessEnv = process.env,
    protected readonly fetchImpl: typeof fetch = fetch
  ) {}

  protected abstract envApiKey(): string | undefined;

  clearModelCache(): void {
    this.discoveryCache.clear();
  }

  protected discoveryFingerprint(): string {
    return providerDiscoveryFingerprint({
      baseUrl: this.modelListUrl,
      credentialKey: this.getApiKey(),
    });
  }

  protected requireApiKey(
    message = `${this.displayName} API key not configured`,
    sessionKey?: string
  ): string {
    const apiKey = sessionKey || this.getApiKey();
    if (!apiKey) throw new Error(message);
    return apiKey;
  }

  protected async discoverModels(apiKey: string, request: ModelDiscovery): Promise<ModelInfo[]> {
    const credentialsVersion = this.credentialsVersion;
    const fingerprint = this.discoveryFingerprint();
    if (!request.force && !request.skipCache) {
      const cached = this.discoveryCache.get(fingerprint);
      if (cached) return cached;
    }
    const remote = await fetchRemoteModelList({
      url: request.url,
      headers: { Authorization: `Bearer ${apiKey}`, ...request.headers },
      fetchImpl: this.fetchImpl,
    });
    if (request.rejectStale && credentialsVersion !== this.credentialsVersion) {
      this.clearModelCache();
      throw new Error(`${this.displayName} credentials changed during model discovery`);
    }
    const models = request.toModels(remote);
    if (!request.skipCache) this.discoveryCache.set(fingerprint, models);
    return request.finishFresh?.(models) ?? models;
  }

  protected credentialsChanged(): void {
    this.probes.clear();
    this.clearModelCache();
  }

  setCredentials(credentials: ProviderCredentials): void {
    const signature = JSON.stringify(credentials);
    if (signature !== this.credentialSignature) {
      this.credentialsVersion++;
      this.credentialsChanged();
    }
    this.credentialSignature = signature;
    this.credentials = credentials;
  }

  getCredentials(): ProviderCredentials | null {
    return this.credentials;
  }

  getApiKey(): string | undefined {
    return (
      this.envApiKey() ||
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
      error: apiKey ? undefined : this.missingKeyMessage,
    });
  }

  protected verifyCredentials(
    probe: Omit<AnthropicCompatProbeOptions, 'providerName' | 'fetchImpl'>,
    providerName = this.displayName
  ): Promise<void> {
    return this.probes.run(`${probe.baseUrl}::${probe.apiKey}::${probe.model}`, () =>
      probeAnthropicCompatCredentials({ ...probe, providerName, fetchImpl: this.fetchImpl })
    );
  }

  protected fetchUsage(url: string, headers: Record<string, string>): Promise<unknown> {
    return fetchUsageJson({
      url,
      headers,
      providerName: this.displayName,
      fetchImpl: this.fetchImpl,
    });
  }

  protected async readUsage<T extends [unknown, ...unknown[]]>(
    read: (apiKey: string) => Promise<T>,
    toReading: (...payloads: T) => UsageReading
  ): Promise<ProviderUsageResult> {
    const apiKey = this.getApiKey();
    if (!apiKey) throw new Error(`${this.displayName} API key not configured`);
    const credentialsVersion = this.credentialsVersion;
    const payloads = await read(apiKey);
    if (credentialsVersion !== this.credentialsVersion) {
      throw new Error(`${this.displayName} API key changed while reading the usage.`);
    }
    if (payloads[0] === null) {
      return { supported: false, provider: this.id, reason: 'not_supported' };
    }
    return { supported: true, provider: this.id, ...toReading(...payloads) };
  }
}
