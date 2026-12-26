import type { MessageHub } from '@hyperneo/shared';
import { oxapHarnessesForProvider } from '@hyperneo/shared/types/oxap-harnesses';
import {
  detectOxapExecutable,
  newSessionOxapRefusal,
  type OxapSettingsDeps,
} from '../oxap/oxap-settings.ts';
import { VOICE_CREDENTIAL_PROVIDER_ID } from './settings-handlers.ts';
import type { CreateProviderParams, ProviderRecord, UpdateProviderParams } from '@hyperneo/shared';
import type {
  ListRemoteModelsOptions,
  ProviderAuthStatusInfo,
  ProviderCredentials,
  ProviderFailureErrorKind,
  ProviderState,
} from '@hyperneo/shared/provider';
import type { ProviderRepository } from '../../storage/repositories/provider-repository.ts';
import type { ProviderCredentialManager } from '../credentials/provider-credential-manager.ts';
import {
  KEYCHAIN_UNAVAILABLE_MESSAGE,
  KeychainUnavailableError,
} from '../credentials/credential-store.js';
import {
  kimiRegion,
  syncProviderToRegistry,
  removeProviderFromRegistry,
} from '../providers/provider-sync.js';
import { getProviderRegistry } from '../providers/registry.js';
import { isCustomEndpointProviderId } from '../providers/custom-endpoint-provider.ts';
import { markBuiltInProviderDisabled } from '../providers/factory.js';
import { withCustomEndpointsLock } from './custom-endpoint-handlers.js';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import { clearCacheAndNotifyProvidersChanged } from './auth-handlers.ts';
import { withProviderLock } from './provider-mutation-lock.ts';
import {
  classifyProviderFailure,
  getProviderFailure,
} from '../providers/provider-failure-store.js';
import { Logger } from '../logger.ts';
import {
  providerRpcReads,
  providerRpcWrites,
  providerWriter,
} from '../../storage/repositories/provider-rpc-writes.ts';

const log = new Logger('provider-handlers');

function resolveProviderState(
  record: ProviderRecord,
  available: boolean,
  auth: ProviderAuthStatusInfo | undefined,
  failureKind: ProviderFailureErrorKind | undefined,
  probeFailed: boolean
): ProviderState {
  if (!record.isEnabled) return 'off';
  if (record.needsLoginAt != null) return 'needs_sign_in';
  const method = auth?.method ?? record.authType;
  if (failureKind === 'credential' || auth?.errorKind === 'credential') {
    return method === 'oauth' ? 'needs_sign_in' : 'refused';
  }
  if (failureKind === 'transient' || auth?.errorKind === 'transient' || probeFailed) {
    return 'unreachable';
  }
  if (record.healthStatus === 'unhealthy') return 'unreachable';
  if (record.authType === 'none' || record.providerId === 'ollama') {
    return available ? 'ready' : 'unreachable';
  }
  if (!available && !auth?.isAuthenticated && !auth?.needsRefresh) return 'needs_sign_in';
  return 'ready';
}

const VALID_PROVIDER_KINDS = new Set(['built_in', 'custom_endpoint']);
const VALID_AUTH_TYPES = new Set(['api_key', 'oauth', 'none']);
const VALID_REMOTE_MODEL_OPTIONS = new Set(['force', 'baseUrl']);

const MAX_PROVIDER_ID_LEN = 128;
const MAX_DISPLAY_NAME_LEN = 256;
const MAX_BASE_URL_LEN = 2048;
const MAX_JSON_FIELD_LEN = 64 * 1024;
const LIMITED_FIELDS = [
  ['baseUrl', MAX_BASE_URL_LEN],
  ['configJson', MAX_JSON_FIELD_LEN],
  ['customEndpointConfigJson', MAX_JSON_FIELD_LEN],
] as const;

function assertMaxLength(field: string, value: string, max: number): void {
  if (value.length > max) throw new Error(`${field} must be ≤ ${max} chars`);
}

function isVoiceCredentialId(providerId: string): boolean {
  return (
    providerId === VOICE_CREDENTIAL_PROVIDER_ID ||
    providerId.startsWith(`${VOICE_CREDENTIAL_PROVIDER_ID}:`)
  );
}

function validateCreateParams(params: unknown): asserts params is CreateProviderParams {
  if (!params || typeof params !== 'object') throw new Error('Invalid provider params');
  const p = params as Record<string, unknown>;
  if (!p.providerId || typeof p.providerId !== 'string') throw new Error('providerId is required');
  if (isVoiceCredentialId(p.providerId))
    throw new Error(`providerId '${p.providerId}' is reserved`);
  assertMaxLength('providerId', p.providerId, MAX_PROVIDER_ID_LEN);
  if (!p.displayName || typeof p.displayName !== 'string')
    throw new Error('displayName is required');
  assertMaxLength('displayName', p.displayName, MAX_DISPLAY_NAME_LEN);
  const kind = typeof p.kind === 'string' ? p.kind : '';
  if (!VALID_PROVIDER_KINDS.has(kind))
    throw new Error(`kind must be one of: ${[...VALID_PROVIDER_KINDS].join(', ')}`);
  const authType = typeof p.authType === 'string' ? p.authType : '';
  if (!VALID_AUTH_TYPES.has(authType))
    throw new Error(`authType must be one of: ${[...VALID_AUTH_TYPES].join(', ')}`);
  for (const [field, max] of LIMITED_FIELDS) {
    const value = p[field];
    if (typeof value === 'string') assertMaxLength(field, value, max);
  }
}

function validateUpdateParams(params: unknown): Partial<UpdateProviderParams> {
  if (!params || typeof params !== 'object') throw new Error('Invalid provider update params');
  const p = params as Record<string, unknown>;
  const out: Partial<UpdateProviderParams> = {};
  if (p.displayName !== undefined) {
    if (typeof p.displayName !== 'string') throw new Error('displayName must be a string');
    assertMaxLength('displayName', p.displayName, MAX_DISPLAY_NAME_LEN);
    out.displayName = p.displayName;
  }
  if (p.authType !== undefined) {
    const authType = typeof p.authType === 'string' ? p.authType : '';
    if (!VALID_AUTH_TYPES.has(authType)) throw new Error('Invalid authType');
    out.authType = authType as 'api_key' | 'oauth' | 'none';
  }
  if (p.isEnabled !== undefined) out.isEnabled = Boolean(p.isEnabled);
  if (p.isDefault !== undefined) out.isDefault = Boolean(p.isDefault);
  if (p.sortOrder !== undefined) out.sortOrder = Number(p.sortOrder);
  for (const [field, max] of LIMITED_FIELDS) {
    if (!(field in p)) continue;
    const value = p[field] === undefined ? undefined : String(p[field]);
    if (value !== undefined) assertMaxLength(field, value, max);
    out[field] = value;
  }
  return out;
}

type RequestCredentials = {
  apiKey?: string;
  baseUrl?: string;
  oauthAccessToken?: string;
  oauthRefreshToken?: string;
  oauthExpiresAt?: number;
};

type SaveOptions = { credentials?: RequestCredentials; checkKey?: boolean };

function needsKeyCheck({ checkKey }: SaveOptions) {
  return checkKey !== undefined && checkKey !== false;
}

async function checkBeforeSave(
  { checkKey, credentials }: SaveOptions,
  { providerId, kind, configJson }: Pick<ProviderRecord, 'providerId' | 'kind' | 'configJson'>
) {
  const apiKey = credentials?.apiKey;
  if (
    checkKey !== true ||
    kind !== 'built_in' ||
    isCustomEndpointProviderId(providerId) ||
    typeof apiKey !== 'string' ||
    !apiKey.trim()
  )
    return 'unknown';
  return getProviderRegistry().checkKey({
    providerId,
    apiKey,
    region: providerId === 'kimi' ? kimiRegion(configJson) : undefined,
  });
}

async function storeRequestedOAuth(
  manager: ProviderCredentialManager,
  providerId: string,
  credentials: RequestCredentials
): Promise<void> {
  const tokens = {
    accessToken: credentials.oauthAccessToken,
    refreshToken: credentials.oauthRefreshToken,
    expiresAt: credentials.oauthExpiresAt,
  };
  if (providerId === 'anthropic')
    await manager.storeOAuthTokens(providerId, tokens, { login: true });
  else await manager.storeOAuthTokens(providerId, tokens);
}

export async function resolveCredentialsForHydration(
  credentialManager: ProviderCredentialManager,
  providerId: string,
  requestCreds: RequestCredentials | undefined
): Promise<ProviderCredentials | null> {
  if (requestCreds?.apiKey) {
    return { type: 'api_key', apiKey: requestCreds.apiKey };
  }
  if (requestCreds?.oauthAccessToken) {
    const stored = await credentialManager.getCredentials(providerId);
    const raw = stored?.type === 'oauth' && stored.raw ? { ...stored.raw } : undefined;
    if (raw) delete raw.owner;
    return {
      type: 'oauth',
      accessToken: requestCreds.oauthAccessToken,
      refreshToken: requestCreds.oauthRefreshToken,
      expiresAt: requestCreds.oauthExpiresAt,
      ...(raw ? { raw } : {}),
    };
  }
  const provider = getProviderRegistry().get(providerId);
  if (provider?.getCredentials) {
    const live = await provider.getCredentials();
    if (live) return live;
  }
  return credentialManager.getCredentials(providerId);
}

function rethrowKeychainError(err: unknown, action: string, providerId: string): never {
  if (err instanceof KeychainUnavailableError) {
    log.warn(`Provider ${action} blocked for ${providerId}: ${KEYCHAIN_UNAVAILABLE_MESSAGE}`);
    throw new Error(KEYCHAIN_UNAVAILABLE_MESSAGE);
  }
  throw err;
}

function normalizeRemoteModelOptions(value: unknown): ListRemoteModelsOptions {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Remote model options must be an object');
  }
  const input = value as Record<string, unknown>;
  const unknown = Object.keys(input).find((key) => !VALID_REMOTE_MODEL_OPTIONS.has(key));
  if (unknown) throw new Error(`Unknown remote model option: ${unknown}`);
  const options: ListRemoteModelsOptions = {};
  if (input.force !== undefined) {
    if (typeof input.force !== 'boolean') throw new Error('force must be a boolean');
    options.force = input.force;
  }
  if (input.baseUrl !== undefined) {
    if (typeof input.baseUrl !== 'string') throw new Error('baseUrl must be a string');
    const baseUrl = input.baseUrl.trim();
    assertMaxLength('baseUrl', baseUrl, MAX_BASE_URL_LEN);
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new Error('Invalid baseUrl');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('baseUrl must use http:// or https://');
    }
    options.baseUrl = baseUrl;
  }
  return options;
}

type RemoteModelRequest = { id: string; options: unknown };

function validateRemoteModelRequest(data: unknown): RemoteModelRequest {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Invalid remote model request');
  }
  const input = data as Record<string, unknown>;
  const unknown = Object.keys(input).find((key) => key !== 'id' && key !== 'options');
  if (unknown) throw new Error(`Unknown remote model request field: ${unknown}`);
  if (typeof input.id !== 'string' || !input.id.trim()) {
    throw new Error('Provider id is required');
  }
  return { id: input.id, options: input.options };
}

export interface ProviderHandlerDeps {
  messageHub: MessageHub;
  providerRepo: ProviderRepository;
  credentialManager: ProviderCredentialManager;
  internalEventBus: InternalEventBus<DaemonInternalEventMap>;
  oxapSettings?: Pick<OxapSettingsDeps, 'settings' | 'key' | 'environment'>;
}

function notifyProvidersChanged(internalEventBus: InternalEventBus<DaemonInternalEventMap>): void {
  internalEventBus.publishAsync('providers.changed', { sessionId: 'global' });
}

export function setupProviderHandlers(deps: ProviderHandlerDeps): void {
  const { messageHub, providerRepo, credentialManager, internalEventBus } = deps;
  const gateway = providerWriter(providerRepo);
  const requireProvider = (id: string): ProviderRecord => {
    const record = providerRepo.getProvider(id);
    if (!record) throw new Error(`Provider ${id} not found`);
    return record;
  };
  const requireMutableProvider = (id: string): ProviderRecord => {
    const record = requireProvider(id);
    if (record.providerId === VOICE_CREDENTIAL_PROVIDER_ID)
      throw new Error(`providerId '${VOICE_CREDENTIAL_PROVIDER_ID}' is reserved`);
    return record;
  };
  const recordHealth = async (id: string, healthStatus: 'healthy' | 'unhealthy') => {
    await gateway.call(providerRpcWrites, 'updateProvider', id, {
      healthStatus,
      lastHealthCheckAt: Date.now(),
    });
    notifyProvidersChanged(internalEventBus);
  };

  messageHub.onRequest('providers.list', async (data) => {
    const records = await gateway.call(providerRpcReads, 'listProviders');
    const registry = getProviderRegistry();
    const enriched = await Promise.all(
      records.map(async (record) => {
        const provider = registry.get(record.providerId);
        let available = false;
        let probeFailed = false;
        try {
          available = (await provider?.isAvailable()) ?? false;
        } catch (error) {
          log.error(`Failed to check availability for ${record.providerId}:`, error);
          probeFailed = true;
        }
        let auth: ProviderAuthStatusInfo | undefined;
        if (record.isEnabled && provider?.getAuthStatus) {
          try {
            auth = await provider.getAuthStatus({ includeAccount: false });
          } catch (error) {
            auth = { isAuthenticated: false, errorKind: classifyProviderFailure(error).errorKind };
          }
        }
        const failure = getProviderFailure(record.providerId);
        const state = resolveProviderState(
          record,
          available,
          auth,
          failure?.errorKind,
          probeFailed
        );
        return { ...record, available, state };
      })
    );
    const options = data as { forNewSession?: boolean; forSettings?: boolean } | undefined;
    if (options?.forSettings === true) {
      const providers = await Promise.all(
        enriched.map(async (record) => {
          const [harness] = oxapHarnessesForProvider(record.providerId);
          const detectedHarnessExecutable = harness && (await detectOxapExecutable(harness));
          return detectedHarnessExecutable ? { ...record, detectedHarnessExecutable } : record;
        })
      );
      return { providers };
    }
    if (options?.forNewSession !== true) return { providers: enriched };
    const installed = deps.oxapSettings?.settings().oxapHub;
    return {
      providers: await Promise.all(
        enriched.map(async (record) => {
          const candidates = oxapHarnessesForProvider(record.providerId);
          const refusals = await Promise.all(
            candidates.map((harness) =>
              newSessionOxapRefusal(
                harness,
                record.providerId,
                record,
                installed,
                deps.oxapSettings
              )
            )
          );
          return { ...record, readyHarnesses: candidates.filter((_, index) => !refusals[index]) };
        })
      ),
    };
  });

  messageHub.onRequest('providers.listRemoteModels', async (data: unknown) => {
    const request = validateRemoteModelRequest(data);
    const record = await gateway.call(providerRpcReads, 'getProvider', request.id);
    if (!record) throw new Error(`Provider ${request.id} not found`);
    const options = normalizeRemoteModelOptions(request.options);
    const provider = getProviderRegistry().get(record.providerId);
    if (!provider) throw new Error(`Provider ${record.providerId} is not registered`);
    if (!provider.listRemoteModels) {
      throw new Error(`Provider ${record.providerId} does not support remote model listing`);
    }
    const models = await provider.listRemoteModels(options);
    return {
      models: models.map(({ id, name }) => ({ id, name: name ?? id, provider: record.providerId })),
    };
  });

  messageHub.onRequest(
    'providers.create',
    async (data: SaveOptions & { params: CreateProviderParams }) => {
      validateCreateParams(data.params);
      const params = { ...data.params };
      const keyCheck = needsKeyCheck(data) ? await checkBeforeSave(data, params) : undefined;
      if (keyCheck && keyCheck !== 'accepted') return { success: false, keyCheck };
      const lock = params.kind === 'custom_endpoint' ? withCustomEndpointsLock : withProviderLock;
      return lock(async () => {
        if (keyCheck && providerRepo.isProviderIdTaken(params.providerId))
          return { success: false, keyCheck: 'unknown' };
        if (keyCheck) params.authType = 'api_key';
        if (
          params.providerId === 'anthropic' &&
          params.authType === 'oauth' &&
          !data.credentials?.oauthAccessToken
        ) {
          params.authType = 'none';
        }
        const record = await gateway.call(providerRpcWrites, 'createProvider', params);

        try {
          if (record.kind !== 'custom_endpoint') {
            if (data.credentials?.apiKey) {
              await credentialManager.storeApiKey(record.providerId, data.credentials.apiKey);
            } else if (data.credentials?.oauthAccessToken) {
              await storeRequestedOAuth(credentialManager, record.providerId, data.credentials);
            }
          }

          if (record.isEnabled) {
            if (record.kind === 'built_in') {
              const { ensureBuiltInProviderRegistered } = await import('../providers/factory.js');
              await ensureBuiltInProviderRegistered(record.providerId);
            }
            const creds = await resolveCredentialsForHydration(
              credentialManager,
              record.providerId,
              data.credentials
            );
            await syncProviderToRegistry(record, creds, false, credentialManager);
          } else if (record.kind === 'built_in') {
            markBuiltInProviderDisabled(record.providerId);
            await removeProviderFromRegistry(record.providerId, { preserveCredentials: true });
          }
        } catch (err) {
          await gateway.call(providerRpcWrites, 'deleteProvider', record.id);
          rethrowKeychainError(err, 'create', record.providerId);
        }

        await clearCacheAndNotifyProvidersChanged(internalEventBus);

        return { success: true, provider: record, ...(keyCheck && { keyCheck }) };
      });
    }
  );

  messageHub.onRequest(
    'providers.update',
    async (
      data: SaveOptions & {
        id: string;
        params: Partial<UpdateProviderParams>;
        expectedConfigJson?: string | null;
      }
    ) => {
      const updates = validateUpdateParams(data.params);
      const before = needsKeyCheck(data) ? requireMutableProvider(data.id) : undefined;
      if (
        before &&
        data.expectedConfigJson !== undefined &&
        data.expectedConfigJson !== (before.configJson ?? null)
      )
        return { success: false, keyCheck: 'unknown', configChanged: true };
      const keyCheck = before ? await checkBeforeSave(data, { ...before, ...updates }) : undefined;
      if (keyCheck && keyCheck !== 'accepted') return { success: false, keyCheck };
      return withProviderLock(async () => {
        const existing = requireMutableProvider(data.id);
        if (
          before &&
          (existing.providerId !== before.providerId ||
            existing.kind !== before.kind ||
            existing.configJson !== before.configJson)
        )
          return { success: false, keyCheck: 'unknown' };
        const lock =
          existing.kind === 'custom_endpoint'
            ? withCustomEndpointsLock
            : (fn: () => Promise<unknown>) => fn();
        return lock(async () => {
          if (data.credentials && existing.kind !== 'custom_endpoint') {
            try {
              if (data.credentials.apiKey) {
                await credentialManager.storeApiKey(existing.providerId, data.credentials.apiKey);
                updates.authType = 'api_key';
              } else if (data.credentials.oauthAccessToken) {
                await storeRequestedOAuth(credentialManager, existing.providerId, data.credentials);
                updates.authType = 'oauth';
              }
            } catch (err) {
              rethrowKeychainError(err, 'update', existing.providerId);
            }
          }

          let record: ProviderRecord | null = null;
          try {
            record = await gateway.call(providerRpcWrites, 'updateProvider', data.id, updates);
            if (!record) throw new Error(`Provider ${data.id} not found`);

            const shouldResync =
              data.credentials !== undefined ||
              updates.baseUrl !== undefined ||
              updates.customEndpointConfigJson !== undefined ||
              updates.configJson !== undefined ||
              updates.isEnabled !== undefined;

            if (shouldResync) {
              if (record.isEnabled === false) {
                if (record.kind === 'built_in') {
                  markBuiltInProviderDisabled(record.providerId);
                }
                await removeProviderFromRegistry(record.providerId, { preserveCredentials: true });
              } else {
                const { ensureBuiltInProviderRegistered } = await import('../providers/factory.js');
                await ensureBuiltInProviderRegistered(record.providerId);
                const creds = await resolveCredentialsForHydration(
                  credentialManager,
                  record.providerId,
                  data.credentials
                );
                await syncProviderToRegistry(record, creds, false, credentialManager);
              }
            }
          } catch (error) {
            if (data.credentials && existing.kind !== 'custom_endpoint') {
              try {
                await clearCacheAndNotifyProvidersChanged(
                  internalEventBus,
                  record?.providerId ?? existing.providerId,
                  providerRepo
                );
              } catch (stripError) {
                log.error(
                  `Failed to clear cache after update error for ${existing.providerId}:`,
                  stripError
                );
              }
            }
            throw error;
          }

          if (!record) throw new Error(`Provider ${data.id} not found`);

          const ownCache = data.credentials && existing.kind !== 'custom_endpoint';
          await clearCacheAndNotifyProvidersChanged(
            internalEventBus,
            ownCache ? record.providerId : undefined,
            ownCache ? providerRepo : undefined
          );

          const finalRecord = providerRepo.getProvider(record.id);
          if (!finalRecord) throw new Error(`Provider ${data.id} not found`);
          return { success: true, provider: finalRecord, ...(keyCheck && { keyCheck }) };
        });
      });
    }
  );

  messageHub.onRequest('providers.delete', async (data: { id: string }) => {
    const record = requireMutableProvider(data.id);
    const lock = record.kind === 'custom_endpoint' ? withCustomEndpointsLock : withProviderLock;
    return lock(async () => {
      if (record.kind !== 'custom_endpoint') {
        try {
          await credentialManager.removeCredentials(record.providerId);
        } catch (error) {
          rethrowKeychainError(error, 'delete', record.providerId);
        }
      }

      if (record.kind === 'built_in') {
        markBuiltInProviderDisabled(record.providerId);
      }
      await gateway.call(providerRpcWrites, 'deleteProvider', data.id);
      await removeProviderFromRegistry(record.providerId);
      await clearCacheAndNotifyProvidersChanged(internalEventBus);
      return { success: true };
    });
  });

  messageHub.onRequest('providers.setDefault', async (data: { id: string }) => {
    return withProviderLock(async () => {
      await gateway.call(providerRpcWrites, 'setDefaultProvider', data.id);
      notifyProvidersChanged(internalEventBus);
      return { success: true };
    });
  });

  messageHub.onRequest('providers.test', async (data: { id: string }) => {
    const record = requireProvider(data.id);

    const provider = getProviderRegistry().get(record.providerId);
    if (!provider) {
      await recordHealth(data.id, 'unhealthy');
      return { healthy: false, error: 'Provider not registered' };
    }

    try {
      const available = await provider.isAvailable();
      if (!available) {
        await recordHealth(data.id, 'unhealthy');
        return { healthy: false, error: 'Provider not available' };
      }
      await provider.getModels();
      await recordHealth(data.id, 'healthy');
      return { healthy: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      await recordHealth(data.id, 'unhealthy');
      return { healthy: false, error };
    }
  });
}
