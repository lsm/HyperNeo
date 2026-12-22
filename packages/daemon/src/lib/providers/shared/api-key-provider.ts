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
import { fetchUsageJson } from './usage-request.ts';

type UsageReading = Omit<
  Extract<ProviderUsageResult, { supported: true }>,
  'supported' | 'provider'
>;

export abstract class ApiKeyProvider {
  abstract readonly id: string;
  abstract readonly displayName: string;
  protected abstract readonly missingKeyMessage: string;

  protected credentials: ProviderCredentials | null = null;
  protected credentialsVersion = 0;
  private credentialSignature: string | undefined;
  private readonly probes = new CredentialProbeCache();

  constructor(
    protected readonly env: NodeJS.ProcessEnv = process.env,
    protected readonly fetchImpl: typeof fetch = fetch
  ) {}

  protected abstract envApiKey(): string | undefined;
  abstract clearModelCache(): void;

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
