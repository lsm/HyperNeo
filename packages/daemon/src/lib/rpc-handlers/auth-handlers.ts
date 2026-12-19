import superpipe, { type PipelineAPI } from 'superpipe';
import type { MessageHub } from '@hyperneo/shared';
import type {
  ProviderAuthStatus,
  ProviderAuthResponse,
  ProviderAuthRequest,
  ProviderCallbackRelayRequest,
  ProviderCallbackRelayResponse,
  ProviderLogoutRequest,
  ProviderLogoutResponse,
  ProviderRefreshRequest,
  ProviderRefreshResponse,
  ListProviderAuthStatusResponse,
  ProviderCredentials,
} from '@hyperneo/shared/provider';
import type { AuthManager } from '../auth-manager.ts';
import type { ProviderCredentialManager } from '../credentials/provider-credential-manager.ts';
import {
  KEYCHAIN_UNAVAILABLE_MESSAGE,
  KeychainUnavailableError,
} from '../credentials/credential-store.js';
import { getProviderRegistry } from '../providers/registry.ts';
import { bumpProviderCatalogEpoch } from '../model-service.js';
import { providerEnvCoordinator } from '../providers/provider-env-enrollment.ts';
import { registerBuiltInProvider } from '../providers/factory.js';
import { AnthropicProvider } from '../providers/anthropic-provider.ts';
import { credentialIdentity } from '../providers/discovery-refresh-pipeline.ts';
import type { ProviderRepository } from '../../storage/repositories/provider-repository.ts';
import {
  providerRpcWrites,
  providerWriter,
} from '../../storage/repositories/provider-rpc-writes.ts';
import {
  applyRecordedFailureToAuthStatus,
  classifyProviderFailure,
} from '../providers/provider-failure-store.js';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import { withProviderLock } from './provider-mutation-lock.ts';
import { Logger } from '../logger.ts';
const log = new Logger('auth-handlers');

type ClearCacheCtx = {
  internalEventBus: InternalEventBus<DaemonInternalEventMap> | undefined;
  providerId?: string;
  providerRepo?: ProviderRepository;
  stripPersisted: boolean;
  persistError?: unknown;
};

async function clearCacheLoadRecord(ctx: ClearCacheCtx): Promise<ClearCacheCtx> {
  if (ctx.providerId && ctx.providerRepo && ctx.stripPersisted) {
    try {
      await providerWriter(ctx.providerRepo).call(
        providerRpcWrites,
        'stripDiscovery',
        ctx.providerId
      );
    } catch (error) {
      ctx.persistError = error;
    }
  }
  return ctx;
}

async function clearCacheInvalidate(ctx: ClearCacheCtx): Promise<ClearCacheCtx> {
  const { clearModelsCache } = await import('../model-service.js');
  clearModelsCache(undefined, ctx.providerId);
  return ctx;
}

function clearCachePublishChanged(ctx: ClearCacheCtx): ClearCacheCtx {
  ctx.internalEventBus?.publishAsync('providers.changed', { sessionId: 'global' });
  return ctx;
}

function clearCacheRethrowIfNeeded(ctx: ClearCacheCtx): ClearCacheCtx {
  if (ctx.persistError) throw ctx.persistError;
  return ctx;
}

const runClearCacheAndNotifyProvidersChanged = (
  superpipe({})('clear-cache-and-notify-providers-changed') as PipelineAPI
)
  .input(['ctx'])
  .pipe(clearCacheLoadRecord, 'ctx', 'ctx')
  .pipe(clearCacheInvalidate, 'ctx', 'ctx')
  .pipe(clearCachePublishChanged, 'ctx', 'ctx')
  .pipe(clearCacheRethrowIfNeeded, 'ctx', 'ctx')
  .endAsync('ctx') as (ctx: ClearCacheCtx) => Promise<ClearCacheCtx>;

export async function clearCacheAndNotifyProvidersChanged(
  internalEventBus: InternalEventBus<DaemonInternalEventMap> | undefined,
  providerId?: string,
  providerRepo?: ProviderRepository,
  stripPersisted = true
): Promise<void> {
  await runClearCacheAndNotifyProvidersChanged({
    internalEventBus,
    providerId,
    providerRepo,
    stripPersisted,
  });
}

async function lockedClearCacheAndNotifyProvidersChanged(
  internalEventBus: InternalEventBus<DaemonInternalEventMap> | undefined,
  providerId?: string,
  providerRepo?: ProviderRepository,
  stripPersisted = true
): Promise<void> {
  await withProviderLock(() =>
    clearCacheAndNotifyProvidersChanged(internalEventBus, providerId, providerRepo, stripPersisted)
  );
}

function serializeProviderLogout(
  logout: (
    request: ProviderLogoutRequest,
    clear: typeof clearCacheAndNotifyProvidersChanged
  ) => Promise<ProviderLogoutResponse>
) {
  return (request: ProviderLogoutRequest) =>
    request.providerId === 'anthropic'
      ? withProviderLock(() => logout(request, clearCacheAndNotifyProvidersChanged))
      : logout(request, lockedClearCacheAndNotifyProvidersChanged);
}

async function removeCredentialsOrKeychainError(
  credentialManager: ProviderCredentialManager | undefined,
  providerId: string,
  retainOwnership = false
): Promise<void> {
  if (!credentialManager) return;
  try {
    if (retainOwnership) await credentialManager.removeCredentials(providerId, true);
    else await credentialManager.removeCredentials(providerId);
  } catch (error) {
    if (error instanceof KeychainUnavailableError) {
      log.warn(`Logout blocked for ${providerId}: ${KEYCHAIN_UNAVAILABLE_MESSAGE}`);
      throw new KeychainUnavailableError(KEYCHAIN_UNAVAILABLE_MESSAGE);
    }
    throw error;
  }
}

export function setupAuthHandlers(
  messageHub: MessageHub,
  authManager: AuthManager,
  credentialManager?: ProviderCredentialManager,
  internalEventBus?: InternalEventBus<DaemonInternalEventMap>,
  providerRepo?: ProviderRepository
): void {
  messageHub.onRequest('auth.status', async () => {
    const authStatus = await authManager.getAuthStatus();
    return { authStatus };
  });

  messageHub.onRequest('auth.providers', async (): Promise<ListProviderAuthStatusResponse> => {
    const registry = getProviderRegistry();
    const providers = registry.getAll();

    const providerStatuses: ProviderAuthStatus[] = await Promise.all(
      providers.map(async (provider) => {
        let authStatus: ProviderAuthStatus = {
          id: provider.id,
          displayName: provider.displayName,
          isAuthenticated: false,
        };

        try {
          if (provider.getAuthStatus) {
            const status = await provider.getAuthStatus();
            authStatus = {
              id: provider.id,
              displayName: provider.displayName,
              isAuthenticated: status.isAuthenticated,
              method: status.method,
              credentialSource: status.credentialSource,
              credentialVersion: status.credentialVersion,
              expiresAt: status.expiresAt,
              needsRefresh: status.needsRefresh,
              user: status.user,
              error: status.error,
              errorKind: status.errorKind,
            };
          } else {
            const available = await provider.isAvailable();
            authStatus = {
              id: provider.id,
              displayName: provider.displayName,
              isAuthenticated: available,
            };
          }
        } catch (error) {
          log.error(`Failed to get auth status for ${provider.id}:`, error);
          const failure = classifyProviderFailure(error);
          authStatus = {
            id: provider.id,
            displayName: provider.displayName,
            isAuthenticated: false,
            error: failure.message,
            errorKind: failure.errorKind,
          };
        }

        return {
          ...authStatus,
          signIn: provider.getSignInState?.(),
          ...applyRecordedFailureToAuthStatus(provider.id, authStatus),
        };
      })
    );

    return { providers: providerStatuses };
  });

  messageHub.onRequest(
    'auth.login',
    async (req: ProviderAuthRequest): Promise<ProviderAuthResponse> => {
      const { providerId } = req;
      const registry = getProviderRegistry();
      await registerBuiltInProvider(registry, providerId);

      const provider = registry.get(providerId);
      if (!provider) {
        return {
          success: false,
          error: `Provider not found: ${providerId}`,
        };
      }

      if (!provider.startOAuthFlow) {
        return {
          success: false,
          error: `Provider ${providerId} does not support OAuth login`,
        };
      }

      try {
        let unsubscribe: (() => void) | undefined;
        const persistCredentials = async (credentials: ProviderCredentials): Promise<void> => {
          bumpProviderCatalogEpoch(providerId);
          let storeError: unknown;
          if (credentials.type === 'oauth') {
            try {
              await credentialManager?.storeOAuthTokens(providerId, credentials);
            } catch (error) {
              storeError = error;
            }
          }
          unsubscribe?.();
          let stripError: unknown;
          try {
            await lockedClearCacheAndNotifyProvidersChanged(
              internalEventBus,
              providerId,
              providerRepo
            );
          } catch (error) {
            stripError = error;
          }
          if (storeError) throw storeError;
          if (stripError) throw stripError;
        };
        if (!provider.submitOAuthCallback) {
          unsubscribe = provider.onCredentialsChanged?.((credentials) =>
            persistCredentials(credentials).catch((error) => {
              log.error(`Failed to persist credentials for ${providerId}:`, error);
            })
          );
        }
        const flowData = await provider.startOAuthFlow();
        if (!provider.onCredentialsChanged && !provider.submitOAuthCallback) {
          const credentials = await provider.getCredentials?.();
          if (credentials) {
            await persistCredentials(credentials);
          }
        }

        return {
          success: true,
          authUrl: flowData.authUrl,
          userCode: flowData.userCode,
          verificationUri: flowData.verificationUri,
          message: flowData.message,
        };
      } catch (error) {
        log.error(`OAuth login failed for ${providerId}:`, error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'OAuth login failed',
        };
      }
    }
  );

  messageHub.onRequest(
    'auth.submitCallback',
    async (req: ProviderCallbackRelayRequest): Promise<ProviderCallbackRelayResponse> => {
      const { providerId, callbackInput } = req;
      const registry = getProviderRegistry();
      await registerBuiltInProvider(registry, providerId);

      const provider = registry.get(providerId);
      if (!provider) {
        return {
          success: false,
          error: `Provider not found: ${providerId}`,
        };
      }

      if (!provider.submitOAuthCallback) {
        return {
          success: false,
          error: `Provider ${providerId} does not support callback relay login`,
        };
      }

      try {
        const persist = async (credentials: ProviderCredentials) => {
          if (
            provider instanceof AnthropicProvider &&
            providerRepo &&
            !providerRepo.getProviderByProviderId(providerId)
          ) {
            await providerWriter(providerRepo).call(providerRpcWrites, 'createProvider', {
              providerId,
              displayName: provider.displayName,
              kind: 'built_in',
              authType: 'none',
              isEnabled: true,
            });
          }
          if (provider instanceof AnthropicProvider) {
            await credentialManager?.storeOAuthTokens(providerId, credentials, { login: true });
          } else {
            await credentialManager?.storeOAuthTokens(providerId, credentials);
          }
        };
        const anthropic = provider instanceof AnthropicProvider;
        const result = anthropic
          ? await provider.submitOAuthCallback(callbackInput, {
              write: persist,
              serialize: withProviderLock,
            })
          : await provider.submitOAuthCallback(callbackInput);
        if (!result.ok) return { success: false, error: result.error };
        const credentials = await provider.getCredentials?.();
        if (credentials?.type === 'oauth') {
          if (!anthropic) await persist(credentials);
          bumpProviderCatalogEpoch(providerId);
          await lockedClearCacheAndNotifyProvidersChanged(
            internalEventBus,
            providerId,
            providerRepo
          );
        }
        return { success: true };
      } catch (error) {
        log.error(`OAuth callback relay failed for ${providerId}:`, error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Callback relay failed',
        };
      }
    }
  );

  messageHub.onRequest(
    'auth.logout',
    serializeProviderLogout(async (req, clear) => {
      const { providerId } = req;
      const registry = getProviderRegistry();

      const provider = registry.get(providerId);
      if (!provider) {
        return {
          success: false,
          error: `Provider not found: ${providerId}`,
        };
      }

      const anthropic = provider instanceof AnthropicProvider ? provider : null;
      if (anthropic?.isAvailable() && !anthropic.ownsLogin && !anthropic.getCredentials()) {
        return { success: false, error: 'The inherited login is managed outside HyperNeo.' };
      }
      const retainOwnership = anthropic?.ownsLogin ?? false;

      let storedCredentials: ProviderCredentials | null = null;
      try {
        bumpProviderCatalogEpoch(providerId);
        const hasEnvironmentCredentials = await providerEnvCoordinator.runWithLease(
          'provider-credential-manager.hasEnvironmentCredentials',
          () => credentialManager?.hasEnvironmentCredentials(providerId) ?? false
        );
        if (!provider.logout && hasEnvironmentCredentials) {
          await removeCredentialsOrKeychainError(credentialManager, providerId, retainOwnership);
          return {
            success: false,
            error: `Provider ${providerId} credentials are managed by environment variables. Remove the environment variable to log out.`,
          };
        }

        try {
          storedCredentials = (await credentialManager?.getCredentials(providerId)) ?? null;
        } catch (readError) {
          await removeCredentialsOrKeychainError(credentialManager, providerId, retainOwnership);
          if (provider.logout) {
            try {
              await provider.logout();
            } catch (logoutError) {
              log.error(`Provider logout failed for ${providerId}:`, logoutError);
            }
          }
          try {
            await clear(internalEventBus, providerId, providerRepo);
          } catch {}
          log.error(`Logout failed for ${providerId}:`, readError);
          return {
            success: false,
            error: readError instanceof Error ? readError.message : 'Logout failed',
          };
        }

        if (!provider.logout && !storedCredentials) {
          const backend = credentialManager?.getCredentialStoreStatus?.().backend;
          const keychainLocked =
            backend === 'keychain-unavailable' || backend === 'keychain-fallback';
          if (keychainLocked) {
            await removeCredentialsOrKeychainError(credentialManager, providerId);
          }
          return {
            success: false,
            error: `Provider ${providerId} credentials are managed by environment variables. Remove the environment variable to log out.`,
          };
        }

        if (provider.logout) {
          await provider.logout();
        }
        await removeCredentialsOrKeychainError(credentialManager, providerId, retainOwnership);
        if (!provider.logout && provider.setCredentials) {
          provider.setCredentials({ type: 'api_key', apiKey: '' });
        }
        try {
          await clear(internalEventBus, providerId, providerRepo);
        } catch {}
        return { success: true };
      } catch (error) {
        try {
          await removeCredentialsOrKeychainError(credentialManager, providerId, retainOwnership);
        } catch (cleanupError) {
          if (!(cleanupError instanceof KeychainUnavailableError)) {
            log.error(`Cleanup after logout failure failed for ${providerId}:`, cleanupError);
          }
        }
        let remainingCredentials: ProviderCredentials | null = null;
        try {
          remainingCredentials = (await provider.getCredentials?.()) ?? null;
        } catch {}
        const identityChanged =
          !storedCredentials ||
          !remainingCredentials ||
          credentialIdentity(storedCredentials) !== credentialIdentity(remainingCredentials);
        if (identityChanged) {
          try {
            await clear(internalEventBus, providerId, providerRepo, identityChanged);
          } catch {}
        }
        log.error(`Logout failed for ${providerId}:`, error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Logout failed',
        };
      }
    })
  );

  messageHub.onRequest(
    'auth.refresh',
    async (req: ProviderRefreshRequest): Promise<ProviderRefreshResponse> => {
      const { providerId } = req;
      const registry = getProviderRegistry();

      const provider = registry.get(providerId);
      if (!provider) {
        return {
          success: false,
          error: `Provider not found: ${providerId}`,
        };
      }

      if (!provider.refreshToken) {
        return {
          success: false,
          error: `Provider ${providerId} does not support token refresh`,
        };
      }

      let preRefreshCredentials: ProviderCredentials | null = null;
      try {
        preRefreshCredentials = (await provider.getCredentials?.()) ?? null;
      } catch {}

      try {
        bumpProviderCatalogEpoch(providerId);
        const outcome = await provider.refreshToken();
        if (outcome === 'superseded') {
          return { success: false, error: 'The provider login changed during refresh.' };
        }
        if (outcome !== 'refreshed') {
          let previousCredentials: ProviderCredentials | null = null;
          try {
            previousCredentials = (await credentialManager?.getCredentials?.(providerId)) ?? null;
          } catch {}
          let cleanupError: unknown;
          let remaining: ProviderCredentials | null | undefined;
          try {
            const isAnthropic = provider instanceof AnthropicProvider;
            if (!isAnthropic) {
              await removeCredentialsOrKeychainError(credentialManager, providerId);
            }
            remaining = await provider.getCredentials?.();
            if (!isAnthropic && remaining?.type === 'oauth') {
              await credentialManager?.storeOAuthTokens(providerId, remaining);
            }
          } catch (error) {
            cleanupError = error;
          }
          const baseline = preRefreshCredentials ?? previousCredentials;
          const identityChanged =
            !remaining ||
            credentialIdentity(baseline) !== credentialIdentity(remaining) ||
            cleanupError !== undefined;
          try {
            await lockedClearCacheAndNotifyProvidersChanged(
              internalEventBus,
              providerId,
              providerRepo,
              identityChanged
            );
          } catch {}
          if (cleanupError) throw cleanupError;
          return {
            success: false,
            error: 'Token refresh failed. Please try logging out and logging in again.',
          };
        }
        const credentials = await provider.getCredentials?.();
        if (credentials?.type === 'oauth') {
          await credentialManager?.storeOAuthTokens(providerId, credentials);
        }
        await lockedClearCacheAndNotifyProvidersChanged(
          internalEventBus,
          providerId,
          providerRepo,
          false
        );
        return { success: true };
      } catch (error) {
        log.error(`Token refresh failed for ${providerId}:`, error);
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Token refresh failed',
        };
      }
    }
  );
}
