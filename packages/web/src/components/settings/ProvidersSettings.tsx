import { useEffect, useRef, useState } from 'preact/hooks';
import { useSignalEffect } from '@preact/signals';
import type { CredentialStoreStatus } from '@hyperneo/shared';
import {
  listProviders,
  deleteProvider,
  updateProvider,
  setDefaultProvider,
  listProviderAuthStatus,
  loginProvider,
  submitProviderCallback,
} from '../../lib/api-helpers.ts';
import { toast } from '../../lib/toast.ts';
import { navigateToSettings } from '../../lib/router.ts';
import { connectionManager } from '../../lib/connection-manager.ts';
import { ConnectionNotReadyError, ConnectionTimeoutError } from '../../lib/errors.ts';
import { connectionState, credentialStoreStatus } from '../../lib/state.ts';
import { SettingsGroup, SettingsSection } from './SettingsSection.tsx';
import { Button } from '../ui/Button.tsx';
import { AddProviderModal } from './AddProviderModal.tsx';
import { OAuthModal, type OAuthFlowState } from './OAuthModal.tsx';
import {
  EditorModal,
  existingToEditor,
  editorToConfig,
  validateEditor,
  testCustomEndpoint,
  type EditorState,
} from './CustomEndpointEditor.tsx';
import { ProviderClient } from './ProviderClient.tsx';
import { ProviderConnection } from './ProviderConnection.tsx';
import { ProviderModels } from './ProviderModels.tsx';
import { ProviderRow } from './ProviderRow.tsx';
import { type EnrichedProvider, orderProviders } from './provider-status.ts';
import { useFetchModels } from './useFetchModels.ts';
import type { ModelsDraft } from './useVisibleModels.ts';

const CONNECTION_GATE_TIMEOUT_MS = 10000;

export function ProvidersSettings() {
  const [providers, setProviders] = useState<EnrichedProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [modelDrafts, setModelDrafts] = useState<Record<string, ModelsDraft | undefined>>({});
  const [loadError, setLoadError] = useState(false);
  const [gateTimeout, setGateTimeout] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(
    () => new URLSearchParams(window.location.search).get('reason') === 'session_expired'
  );
  const loadGenerationRef = useRef(0);
  const hasLoadedProvidersRef = useRef(false);
  const reconnectPendingRef = useRef(false);
  const autoRetriedRef = useRef(false);
  const autoRetryShowsLoadingRef = useRef(true);
  const [showAddModal, setShowAddModal] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [oauthFlow, setOauthFlow] = useState<OAuthFlowState | null>(null);
  const [customEditor, setCustomEditor] = useState<EditorState | null>(null);
  const [editingCustomId, setEditingCustomId] = useState<string | null>(null);
  const [savingCustom, setSavingCustom] = useState(false);
  const [testingCustom, setTestingCustom] = useState(false);
  const [credentialStore, setCredentialStore] = useState<CredentialStoreStatus | null>(
    credentialStoreStatus.value
  );
  useSignalEffect(() => {
    setCredentialStore(credentialStoreStatus.value);
  });
  const { fetchingModels, fetchedModels, fetchModelsError, handleFetchModels } =
    useFetchModels(customEditor);

  const loadProviders = async (showLoading = true) => {
    const generation = ++loadGenerationRef.current;
    autoRetryShowsLoadingRef.current = showLoading;
    try {
      if (showLoading) setLoading(true);
      setLoadError(false);
      setGateTimeout(false);
      await connectionManager.onConnected(CONNECTION_GATE_TIMEOUT_MS);
      if (generation !== loadGenerationRef.current) return;
      const [{ providers: records }, authResponse] = await Promise.all([
        listProviders({ forSettings: true }),
        listProviderAuthStatus().catch((_err) => {
          toast.warning('Auth status unavailable — showing cached state');
          return null;
        }),
      ]);
      if (generation !== loadGenerationRef.current) return;
      autoRetriedRef.current = false;
      hasLoadedProvidersRef.current = true;
      if (sessionExpired) {
        setSessionExpired(false);
        const params = new URLSearchParams(window.location.search);
        params.delete('reason');
        const query = params.toString();
        window.history.replaceState(
          null,
          '',
          `${window.location.pathname}${query ? `?${query}` : ''}`
        );
      }
      const authById = new Map(authResponse?.providers.map((a) => [a.id, a]));
      const previousAuthById = new Map(providers.map((p) => [p.providerId, p.authStatus]));
      const enriched = records.map((r) => ({
        ...r,
        authStatus: authResponse ? authById.get(r.providerId) : previousAuthById.get(r.providerId),
      }));
      setProviders(enriched);
      if (oauthFlow && !enriched.some((p) => p.providerId === oauthFlow.providerId)) {
        setOauthFlow(null);
      }
    } catch (err) {
      if (generation !== loadGenerationRef.current) return;
      setLoadError(true);
      setGateTimeout(
        err instanceof ConnectionTimeoutError || err instanceof ConnectionNotReadyError
      );
      if (showLoading) toast.error('Failed to load providers');
    } finally {
      if (generation === loadGenerationRef.current) {
        setLoading(false);
      }
    }
  };

  const loadProvidersRef = useRef(loadProviders);
  loadProvidersRef.current = loadProviders;

  useEffect(() => {
    loadProviders();
    return () => {
      loadGenerationRef.current++;
    };
  }, []);

  useEffect(() => {
    const hub = connectionManager.getHubIfConnected();
    if (!hub) {
      if (hasLoadedProvidersRef.current) reconnectPendingRef.current = true;
      return;
    }
    if (reconnectPendingRef.current) {
      reconnectPendingRef.current = false;
      if (!loadError || autoRetriedRef.current) {
        loadProvidersRef.current(false);
      }
    }
    const unsub = hub.onEvent('providers.changed', () => {
      loadProvidersRef.current(!hasLoadedProvidersRef.current);
    });
    return () => {
      unsub();
    };
  }, [connectionState.value]);

  useEffect(() => {
    if (connectionState.value !== 'connected' || !loadError) return;
    if (autoRetriedRef.current) return;
    autoRetriedRef.current = true;
    loadProviders(autoRetryShowsLoadingRef.current);
  }, [connectionState.value, loadError]);

  const handleRetry = () => {
    if (!connectionManager.isConnected()) {
      connectionManager.reconnect();
    }
    loadProviders();
  };

  useEffect(() => {
    if (!oauthFlow || (oauthFlow.authUrl && oauthFlow.providerId === 'anthropic')) return;
    const pollInterval = setInterval(async () => {
      try {
        const response = await listProviderAuthStatus();
        const provider = response.providers.find((p) => p.id === oauthFlow.providerId);
        const signIn = provider?.signIn ?? (provider?.isAuthenticated ? 'done' : 'waiting');
        if (signIn === 'waiting') return;
        setOauthFlow(null);
        if (signIn === 'failed') {
          toast.error(`${oauthFlow.providerName} sign-in did not finish. Try again.`);
          return;
        }
        toast.success(`${oauthFlow.providerName} authenticated successfully`);
        await loadProviders();
      } catch {}
    }, 2000);
    return () => clearInterval(pollInterval);
  }, [oauthFlow]);

  const handleToggleEnabled = async (provider: EnrichedProvider) => {
    setPendingId(provider.id);
    try {
      await updateProvider(provider.id, { isEnabled: !provider.isEnabled });
      toast.success(`${provider.displayName} ${provider.isEnabled ? 'disabled' : 'enabled'}`);
      await loadProviders();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Update failed');
    } finally {
      setPendingId(null);
    }
  };

  const handleSetDefault = async (provider: EnrichedProvider) => {
    if (provider.isDefault) return;
    setPendingId(provider.id);
    try {
      await setDefaultProvider(provider.id);
      toast.success(`${provider.displayName} set as default`);
      await loadProviders();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Update failed');
    } finally {
      setPendingId(null);
    }
  };

  const handleDelete = async (provider: EnrichedProvider) => {
    if (!confirm(`Delete provider "${provider.displayName}"?`)) return;
    setPendingId(provider.id);
    try {
      await deleteProvider(provider.id);
      toast.success(`${provider.displayName} deleted`);
      await loadProviders();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Delete failed');
    } finally {
      setPendingId(null);
    }
  };

  const handleOAuthLogin = async (provider: EnrichedProvider) => {
    setPendingId(provider.id);
    try {
      const response = await loginProvider(provider.providerId);
      if (!response.success) {
        toast.error(response.error || 'Failed to start OAuth flow');
        return;
      }
      setOauthFlow({
        providerId: provider.providerId,
        providerName: provider.displayName,
        authUrl: response.authUrl,
        userCode: response.userCode,
        verificationUri: response.verificationUri,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setPendingId(null);
    }
  };

  const handleEditCustom = (provider: EnrichedProvider) => {
    if (!provider.customEndpointConfigJson) return;
    try {
      const config = JSON.parse(
        provider.customEndpointConfigJson
      ) as import('@hyperneo/shared').CustomEndpointConfig;
      setCustomEditor(existingToEditor(config));
      setEditingCustomId(provider.id);
    } catch {
      toast.error('Failed to parse custom endpoint config');
    }
  };

  const handleSaveCustom = async () => {
    if (!customEditor || !editingCustomId) return;
    const err = validateEditor(customEditor);
    if (err) {
      toast.error(err);
      return;
    }
    try {
      setSavingCustom(true);
      const config = editorToConfig(customEditor);
      await updateProvider(
        editingCustomId,
        {
          displayName: config.name,
          baseUrl: config.baseUrl,
          customEndpointConfigJson: JSON.stringify(config),
        },
        config.apiKey ? { apiKey: config.apiKey } : undefined
      );
      toast.success(`Updated '${config.name}'`);
      setCustomEditor(null);
      setEditingCustomId(null);
      await loadProviders();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setSavingCustom(false);
    }
  };

  const handleTestCustom = async () => {
    if (!customEditor) return;
    try {
      setTestingCustom(true);
      const result = await testCustomEndpoint(customEditor);
      if (result.success) {
        toast.success(result.message);
      } else {
        toast.error(result.message);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Test failed');
    } finally {
      setTestingCustom(false);
    }
  };

  if (loading && providers.length === 0) {
    return (
      <SettingsSection title="Providers">
        <div class="text-fg-muted text-sm">Loading providers...</div>
      </SettingsSection>
    );
  }

  return (
    <>
      <SettingsSection
        title="Providers"
        description="The services HyperNeo can use to run models."
        actions={
          <Button size="sm" variant="primary" onClick={() => setShowAddModal(true)}>
            Add provider
          </Button>
        }
      >
        <div class="space-y-4">
          {(credentialStore?.backend === 'keychain-unavailable' ||
            credentialStore?.backend === 'keychain-fallback') && (
            <div
              class={`rounded-lg border px-4 py-3 ${
                credentialStore.backend === 'keychain-fallback'
                  ? 'border-accent/30 bg-accent/10'
                  : 'border-warning/30 bg-warning/10'
              }`}
            >
              <p
                class={`text-sm font-medium ${
                  credentialStore.backend === 'keychain-fallback' ? 'text-accent' : 'text-warning'
                }`}
              >
                {credentialStore.backend === 'keychain-fallback'
                  ? 'Using local encrypted storage (macOS Keychain unavailable)'
                  : 'macOS Keychain unavailable'}
              </p>
              <p
                class={`text-xs mt-1 ${
                  credentialStore.backend === 'keychain-fallback'
                    ? 'text-accent/80'
                    : 'text-warning/80'
                }`}
              >
                {credentialStore.backend === 'keychain-fallback'
                  ? (credentialStore.warning ??
                      'macOS Keychain is locked or unavailable; using local encrypted file storage. ' +
                        'Run `security unlock-keychain` (prompts for your login password) or restart ' +
                        'HyperNeo from a GUI session to restore Keychain persistence.') +
                    ' Note: file storage is encrypted but weaker than Keychain — any same-user process can read both the encrypted file and its key. Use environment variables for stronger isolation on headless deployments.'
                  : (credentialStore.warning ??
                    'Persistent credential storage is unavailable until macOS Keychain is unlocked. Run `security unlock-keychain`, launch HyperNeo from a desktop/GUI session, or use environment variables / a secret manager for headless deployments.')}
              </p>
            </div>
          )}

          {loadError && autoRetryShowsLoadingRef.current && providers.length > 0 && (
            <div class="flex items-center justify-between gap-3 rounded-lg border border-danger/30 bg-danger/10 px-4 py-2">
              <p class="text-sm text-danger-soft">
                {sessionExpired
                  ? 'Your session expired.'
                  : gateTimeout
                    ? 'Could not reach the HyperNeo daemon — showing cached providers.'
                    : 'Failed to reload providers — showing cached providers.'}
              </p>
              <Button size="sm" variant="secondary" onClick={handleRetry}>
                Retry
              </Button>
            </div>
          )}

          {loadError && autoRetryShowsLoadingRef.current && providers.length === 0 ? (
            <div class="rounded-lg border border-danger/30 bg-danger/10 px-4 py-6 text-center">
              <p class="text-sm text-danger-soft">
                {sessionExpired ? 'Your session expired.' : 'Failed to load providers.'}
              </p>
              <p class="text-xs text-fg-muted mt-1">
                {sessionExpired
                  ? 'Re-authenticate, then retry to reload your providers.'
                  : gateTimeout
                    ? 'Could not reach the HyperNeo daemon — check that it is running, then retry.'
                    : 'The load failed. Try again in a moment.'}
              </p>
              <div class="mt-3">
                <Button size="sm" variant="secondary" onClick={handleRetry}>
                  Retry
                </Button>
              </div>
            </div>
          ) : providers.length === 0 ? (
            <div class="rounded-lg border border-dashed border-line-strong px-4 py-6 text-center">
              <p class="text-sm text-fg-muted">No providers configured.</p>
              <p class="text-xs text-fg-faint mt-1">Add a provider to start using AI models.</p>
            </div>
          ) : null}

          {providers.length > 0 && (
            <SettingsGroup>
              {orderProviders(providers).map((provider) => {
                const isExpanded = expandedId === provider.id;
                const isPending = pendingId === provider.id;
                const isCustom = provider.kind === 'custom_endpoint';
                return (
                  <div key={provider.id} class="overflow-hidden">
                    <ProviderRow
                      provider={provider}
                      expanded={isExpanded}
                      busy={isPending}
                      onOpen={() => setExpandedId(isExpanded ? null : provider.id)}
                      onToggleEnabled={() => handleToggleEnabled(provider)}
                    />

                    {isExpanded && (
                      <div class="px-4 py-4 border-t border-white/[0.06]">
                        <ProviderConnection
                          provider={provider}
                          onChanged={() => loadProviders(false)}
                          onSignIn={() => handleOAuthLogin(provider)}
                          signingIn={isPending}
                          onEditServer={() => handleEditCustom(provider)}
                        />
                        {!isCustom && (
                          <ProviderModels
                            provider={provider}
                            draft={modelDrafts[provider.id]}
                            onDraft={(draft) =>
                              setModelDrafts((drafts) => ({ ...drafts, [provider.id]: draft }))
                            }
                            onSaved={() => loadProviders(false)}
                          />
                        )}

                        <ProviderClient provider={provider} onSaved={() => loadProviders(false)} />
                        <div class="flex gap-2 pt-1">
                          {!provider.isDefault && (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => handleSetDefault(provider)}
                              disabled={isPending}
                            >
                              Make default
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="danger"
                            onClick={() => handleDelete(provider)}
                            loading={isPending}
                            disabled={isPending}
                          >
                            Delete
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </SettingsGroup>
          )}

          <p class="px-1 text-xs text-fg-faint">
            Choose the model new sessions start with in{' '}
            <button
              type="button"
              class="text-accent hover:underline"
              onClick={() => navigateToSettings('harness')}
            >
              Sessions &amp; Clients
            </button>
            .
          </p>
        </div>
      </SettingsSection>

      {showAddModal && (
        <AddProviderModal
          existingProviderIds={providers.map((p) => p.providerId)}
          onClose={() => setShowAddModal(false)}
          onProviderAdded={() => loadProviders(false)}
          onSignInStarted={(flow) => {
            setShowAddModal(false);
            setOauthFlow(flow);
            void loadProviders(false);
          }}
        />
      )}

      {oauthFlow && (
        <OAuthModal
          providerName={oauthFlow.providerName}
          authUrl={oauthFlow.authUrl}
          userCode={oauthFlow.userCode}
          verificationUri={oauthFlow.verificationUri}
          onCancel={() => {
            setOauthFlow(null);
            loadProviders();
          }}
          onComplete={() => {
            setOauthFlow(null);
            toast.success(`${oauthFlow.providerName} authenticated successfully`);
            loadProviders();
          }}
          onSubmitCallback={
            oauthFlow.providerId === 'anthropic'
              ? (input) => submitProviderCallback(oauthFlow.providerId, input)
              : undefined
          }
        />
      )}

      {customEditor && editingCustomId && (
        <EditorModal
          state={customEditor}
          existingIds={[]}
          onChange={setCustomEditor}
          onSave={handleSaveCustom}
          onClose={() => {
            setCustomEditor(null);
            setEditingCustomId(null);
          }}
          saving={savingCustom}
          onTest={handleTestCustom}
          testing={testingCustom}
          onFetchModels={handleFetchModels}
          fetchingModels={fetchingModels}
          fetchedModels={fetchedModels}
          fetchModelsError={fetchModelsError}
        />
      )}
    </>
  );
}
