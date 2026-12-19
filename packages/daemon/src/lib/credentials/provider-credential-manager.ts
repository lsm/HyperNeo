import type { Database } from '../../storage/sqlite-compat.ts';
import type { ProviderCredentials } from '@hyperneo/shared/provider';
import type { CredentialStoreStatus } from '@hyperneo/shared/state-types';
import { clearProviderFailure } from '../providers/provider-failure-store.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { providerRpcWrites } from '../../storage/repositories/provider-rpc-writes.ts';
import {
  createCredentialStore,
  credentialService,
  DatabaseCredentialStore,
  type CredentialStore,
} from './credential-store.js';

const DEFAULT_ACCOUNT = 'default';
const ANTHROPIC_SETTINGS_ACCOUNT = 'settings';

const PROVIDER_ENV_KEYS: Record<string, string[]> = {
  anthropic: ['ANTHROPIC_API_KEY'],
  glm: ['GLM_API_KEY', 'ZHIPU_API_KEY'],
  kimi: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
  minimax: ['MINIMAX_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  'command-code': ['COMMAND_CODE_API_KEY'],
  ollama: ['OLLAMA_API_KEY'],
  'ollama-cloud': ['OLLAMA_CLOUD_API_KEY'],
  'anthropic-codex': ['OPENAI_API_KEY'],
  'anthropic-copilot': ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN'],
  exa: ['EXA_API_KEY'],
};

const PROVIDER_ENV_OAUTH_KEYS: Record<string, string[]> = {
  anthropic: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'],
};

export interface CredentialWriteHooks {
  onCredentialsWritten?: (providerId: string) => void;
}

export class ProviderCredentialManager {
  static create(db: Database, env: NodeJS.ProcessEnv = process.env): ProviderCredentialManager {
    const store = createCredentialStore(db);
    const localStore =
      store instanceof DatabaseCredentialStore ? store : new DatabaseCredentialStore(db);
    return new ProviderCredentialManager(store, db, env, localStore);
  }

  private hooks: CredentialWriteHooks = {};
  private anthropicWrites: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: CredentialStore,
    private readonly db: Database,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly localStore?: CredentialStore
  ) {}

  setCredentialWriteHooks(hooks: CredentialWriteHooks): void {
    this.hooks = hooks;
  }

  getCredentialStore(): CredentialStore {
    return this.store;
  }

  async storeApiKey(providerId: string, apiKey: string): Promise<void> {
    const credentials: ProviderCredentials = { type: 'api_key', apiKey };
    const write = async () => {
      const owned = providerId === 'anthropic' && (await this.hasAnthropicSettingsLogin());
      await (owned ? this.localStore! : this.store).set(
        credentialService(providerId),
        owned ? ANTHROPIC_SETTINGS_ACCOUNT : DEFAULT_ACCOUNT,
        JSON.stringify(credentials)
      );
      await this.updateProviderAuth(providerId, 'api_key', 'healthy');
    };
    if (providerId === 'anthropic') await this.writeAnthropicLogin(write);
    else await write();
    this.afterCredentialWrite(providerId);
  }

  async storeOAuthTokens(
    providerId: string,
    tokens: ProviderCredentials | Record<string, unknown>,
    options?: { login?: boolean }
  ): Promise<void> {
    const credentials = normalizeOAuthCredentials(tokens);
    if (providerId === 'anthropic' && this.localStore) {
      const store = this.localStore;
      const written = await this.writeAnthropicLogin(async () => {
        const previous = await this.readAnthropicSettingsLogin();
        if (previous === 'null' && !options?.login) return false;
        const service = credentialService(providerId);
        await store.set(service, ANTHROPIC_SETTINGS_ACCOUNT, JSON.stringify(credentials));
        try {
          await this.updateProviderAuth(providerId, 'oauth', 'healthy');
        } catch (error) {
          if (previous == null) await store.delete(service, ANTHROPIC_SETTINGS_ACCOUNT);
          else await store.set(service, ANTHROPIC_SETTINGS_ACCOUNT, previous);
          throw error;
        }
        return true;
      });
      if (!written) return;
    } else {
      await this.store.set(
        credentialService(providerId),
        DEFAULT_ACCOUNT,
        JSON.stringify(credentials)
      );
      await this.updateProviderAuth(providerId, 'oauth', 'healthy');
    }
    this.afterCredentialWrite(providerId);
  }

  async getCredentials(providerId: string): Promise<ProviderCredentials | null> {
    if (providerId === 'anthropic') {
      const local = await this.readAnthropicSettingsLogin();
      if (local != null) return JSON.parse(local) as ProviderCredentials | null;
    }
    const data = await this.store.get(credentialService(providerId), DEFAULT_ACCOUNT);
    if (!data) return null;
    return JSON.parse(data) as ProviderCredentials;
  }

  async removeCredentials(providerId: string, retainOwnership = false): Promise<void> {
    if (providerId === 'anthropic' && this.localStore) {
      const store = this.localStore;
      await this.writeAnthropicLogin(async () => {
        const local = await this.readAnthropicSettingsLogin();
        if (
          retainOwnership ||
          local != null ||
          (await this.getCredentials(providerId))?.type === 'oauth'
        ) {
          await store.set(credentialService(providerId), ANTHROPIC_SETTINGS_ACCOUNT, 'null');
        } else {
          await this.store.delete(credentialService(providerId), DEFAULT_ACCOUNT);
        }
      });
      return;
    }
    await this.store.delete(credentialService(providerId), DEFAULT_ACCOUNT);
  }

  async hasAnthropicSettingsLogin(): Promise<boolean> {
    return (await this.readAnthropicSettingsLogin()) != null;
  }

  private readAnthropicSettingsLogin(): Promise<string | null> | undefined {
    return this.localStore?.get(credentialService('anthropic'), ANTHROPIC_SETTINGS_ACCOUNT);
  }

  private writeAnthropicLogin<T>(write: () => Promise<T>): Promise<T> {
    const result = this.anthropicWrites.then(write, write);
    this.anthropicWrites = result.catch(() => {});
    return result;
  }

  hasEnvironmentCredentials(providerId: string): boolean {
    return !!(
      this.getEnvValue(PROVIDER_ENV_KEYS[providerId]) ||
      this.getEnvValue(PROVIDER_ENV_OAUTH_KEYS[providerId])
    );
  }

  async migrateFromEnv(providerId: string): Promise<boolean> {
    const apiKey = this.getEnvValue(PROVIDER_ENV_KEYS[providerId]);
    if (apiKey) {
      await this.storeApiKey(providerId, apiKey);
      return true;
    }

    const accessToken = this.getEnvValue(PROVIDER_ENV_OAUTH_KEYS[providerId]);
    if (!accessToken) return false;
    await this.storeOAuthTokens(providerId, { type: 'oauth', accessToken });
    return true;
  }

  async listCredentialProviderIds(): Promise<string[]> {
    const services = await this.store.listServices('neokai.provider.');
    return services.map((service) => service.replace(/^neokai\.provider\./, ''));
  }

  private afterCredentialWrite(providerId: string): void {
    clearProviderFailure(providerId);
    this.hooks.onCredentialsWritten?.(providerId);
  }

  markProviderHealth(providerId: string, healthStatus: 'unknown' | 'healthy' | 'unhealthy'): void {
    if (!this.hasProvidersTable()) return;
    this.db
      .prepare(
        `UPDATE providers
         SET health_status = ?, last_health_check_at = ?, updated_at = ?
         WHERE provider_id = ? OR id = ?`
      )
      .run(healthStatus, Date.now(), Date.now(), providerId, providerId);
  }

  getCredentialStoreStatus(): CredentialStoreStatus {
    if (typeof this.store.getStatus === 'function') {
      return this.store.getStatus();
    }
    return { backend: 'database', keychainAvailable: false };
  }

  registerStatusChangeCallback(callback: () => void): void {
    const store = this.store as CredentialStore & {
      setStatusChangeCallback?(cb: () => void): void;
    };
    if (typeof store.setStatusChangeCallback === 'function') {
      store.setStatusChangeCallback(callback);
    }
  }

  private getEnvValue(keys: string[] | undefined): string | undefined {
    for (const key of keys ?? []) {
      const value = this.env[key]?.trim();
      if (value) return value;
    }
    return undefined;
  }

  private async updateProviderAuth(
    providerId: string,
    authType: 'api_key' | 'oauth' | 'none',
    healthStatus: 'unknown' | 'healthy' | 'unhealthy'
  ): Promise<void> {
    if (!this.hasProvidersTable()) return;
    await gatewayFor(this.db).call(
      providerRpcWrites,
      'recordAuth',
      providerId,
      authType,
      healthStatus
    );
  }

  private hasProvidersTable(): boolean {
    const row = this.db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='providers'"
      )
      .get();
    return row !== null;
  }
}

function normalizeOAuthCredentials(
  tokens: ProviderCredentials | Record<string, unknown>
): ProviderCredentials {
  if ('type' in tokens && tokens.type === 'oauth') return tokens as ProviderCredentials;
  const tokenRecord = tokens as Record<string, unknown>;
  return {
    type: 'oauth',
    accessToken: stringValue(tokenRecord.accessToken) ?? stringValue(tokenRecord.access_token),
    refreshToken: stringValue(tokenRecord.refreshToken) ?? stringValue(tokenRecord.refresh_token),
    expiresAt:
      numberValue(tokenRecord.expiresAt) ??
      numberValue(tokenRecord.expires_at) ??
      numberValue(tokenRecord.expires) ??
      expiresAtFromTtl(tokenRecord.expires_in),
    raw: tokenRecord,
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function expiresAtFromTtl(value: unknown): number | undefined {
  const ttlSeconds = numberValue(value);
  return ttlSeconds === undefined ? undefined : Date.now() + ttlSeconds * 1000;
}
