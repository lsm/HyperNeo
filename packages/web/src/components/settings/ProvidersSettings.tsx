import { OXAP_HARNESSES, isOxapHarness, oxapHarness } from '@hyperneo/shared/types/oxap-harnesses';
import { invokeOperation, requireAccepted } from '../../lib/operations.ts';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useSignalEffect } from '@preact/signals';
import { GLOBAL_SYSTEM_SNAPSHOT_REQUEST, STATE_CHANNELS } from '@hyperneo/shared';
import type { CredentialStoreStatus, GlobalSystemSnapshot, GlobalSettings } from '@hyperneo/shared';
import {
  listProviders,
  deleteProvider,
  updateProvider,
  setDefaultProvider,
  testProvider,
  listProviderAuthStatus,
  loginProvider,
  logoutProvider,
  refreshProvider,
  submitProviderCallback,
} from '../../lib/api-helpers.ts';
import { toast } from '../../lib/toast.ts';
import { navigateToSettings } from '../../lib/router.ts';
import { connectionManager } from '../../lib/connection-manager.ts';
import { ConnectionNotReadyError, ConnectionTimeoutError } from '../../lib/errors.ts';
import { connectionState, credentialStoreStatus, globalSettings } from '../../lib/state.ts';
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
import { mergeProviderConfig } from './provider-config.ts';
import { ProviderModels } from './ProviderModels.tsx';
import { ProviderRow } from './ProviderRow.tsx';
import { type EnrichedProvider, orderProviders } from './provider-status.ts';
import { useFetchModels } from './useFetchModels.ts';

function readKimiRegion(provider: EnrichedProvider): 'china' | 'global' {
  if (!provider.configJson) return 'china';
  try {
    const parsed = JSON.parse(provider.configJson) as { region?: unknown };
    return parsed.region === 'global' ? 'global' : 'china';
  } catch {
    return 'china';
  }
}

const KIMI_REGION_LABELS: Record<'china' | 'global', string> = {
  china: 'China (api.kimi.com)',
  global: 'Global (api.moonshot.ai)',
};

const CONNECTION_GATE_TIMEOUT_MS = 10000;

export function ProvidersSettings() {
  const [hubBinary, setHubBinary] = useState<GlobalSettings['oxapHub']>();
  const [harnessDrafts, setHarnessDrafts] = useState<
    Record<string, { harness: string; executable: string; modelProvider?: string }>
  >({});
  const [providers, setProviders] = useState<EnrichedProvider[]>([]);
  const [loading, setLoading] = useState(true);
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
  const [apiKeys, setApiKeys] = useState<Record<string, string>>({});
  const [kimiRegions, setKimiRegions] = useState<Record<string, 'china' | 'global'>>({});
  const lastSyncedKimiRegions = useRef<Record<string, 'china' | 'global'>>({});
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
      const nextRegions: Record<string, 'china' | 'global'> = {};
      for (const p of enriched) {
        if (p.providerId === 'kimi') {
          nextRegions[p.id] = readKimiRegion(p);
        }
      }
      const syncedRegions = lastSyncedKimiRegions.current;
      setKimiRegions((prev) => {
        const merged: Record<string, 'china' | 'global'> = { ...nextRegions };
        for (const [id, edited] of Object.entries(prev)) {
          if (id in nextRegions && edited !== syncedRegions[id]) {
            merged[id] = edited;
          }
        }
        return merged;
      });
      lastSyncedKimiRegions.current = nextRegions;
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
        if (provider?.isAuthenticated) {
          setOauthFlow(null);
          toast.success(`${oauthFlow.providerName} authenticated successfully`);
          await loadProviders();
        }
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

  const handleTest = async (provider: EnrichedProvider) => {
    setPendingId(provider.id);
    try {
      const result = await testProvider(provider.id);
      if (result.healthy) {
        toast.success(`${provider.displayName} is healthy`);
      } else {
        toast.error(`${provider.displayName} unhealthy: ${result.error || 'unknown'}`);
      }
      await loadProviders();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Test failed');
    } finally {
      setPendingId(null);
    }
  };

  const handleUpdateApiKey = async (provider: EnrichedProvider) => {
    const key = apiKeys[provider.id]?.trim();
    if (!key) {
      toast.error('API key is required');
      return;
    }
    setPendingId(provider.id);
    try {
      await updateProvider(provider.id, {}, { apiKey: key });
      toast.success(`API key updated for ${provider.displayName}`);
      setApiKeys((prev) => ({ ...prev, [provider.id]: '' }));
      await loadProviders();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Update failed');
    } finally {
      setPendingId(null);
    }
  };

  const handleUpdateKimiRegion = async (provider: EnrichedProvider) => {
    const region = kimiRegions[provider.id] ?? 'china';
    setPendingId(provider.id);
    try {
      await updateProvider(provider.id, {
        configJson: mergeProviderConfig(provider, { region }),
      });
      lastSyncedKimiRegions.current = {
        ...lastSyncedKimiRegions.current,
        [provider.id]: region,
      };
      toast.success(`${provider.displayName} region set to ${KIMI_REGION_LABELS[region]}`);
      await loadProviders();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Update failed');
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

  const handleOAuthLogout = async (provider: EnrichedProvider) => {
    setPendingId(provider.id);
    try {
      const response = await logoutProvider(provider.providerId);
      if (!response.success) {
        toast.error(response.error || 'Logout failed');
        return;
      }
      toast.success(`Logged out from ${provider.displayName}`);
      await loadProviders();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Logout failed');
    } finally {
      setPendingId(null);
    }
  };

  const handleOAuthRefresh = async (provider: EnrichedProvider) => {
    setPendingId(provider.id);
    try {
      const response = await refreshProvider(provider.providerId);
      if (response.success) {
        toast.success(`Token refreshed for ${provider.displayName}`);
        await loadProviders();
      } else {
        toast.error(response.error || 'Refresh failed');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Refresh failed');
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

  const saveHarness = async (
    provider: EnrichedProvider,
    draft: { harness: string; executable: string; modelProvider?: string },
    hasExecutableField: boolean,
    hasModelProviderField: boolean
  ) => {
    setPendingId(provider.id);
    try {
      const hub = connectionManager.getHubIfConnected();
      if (!hub) throw new Error('Not connected');
      requireAccepted(
        await invokeOperation(
          hub,
          'oxap.settings.save',
          {
            providerId: provider.providerId,
            harness: draft.harness,
            settings: {
              ...(hasExecutableField ? { executable: draft.executable } : {}),
              ...(hasModelProviderField && draft.modelProvider !== undefined
                ? { model_provider: draft.modelProvider.trim() }
                : {}),
            },
          },
          { timeout: 300_000 }
        )
      );
      await loadProviders(false);
      try {
        const snapshot = await hub.request<GlobalSystemSnapshot>(
          STATE_CHANNELS.GLOBAL_SNAPSHOT,
          GLOBAL_SYSTEM_SNAPSHOT_REQUEST
        );
        setHubBinary(snapshot.settings?.settings?.oxapHub);
      } catch {
        toast.warning('Client saved. Could not refresh OXAP installation details.');
      }
      toast.success('Client saved');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not save client');
    } finally {
      setPendingId(null);
    }
  };

  const healthDotClass = (status: string) => {
    switch (status) {
      case 'healthy':
        return 'bg-success';
      case 'unhealthy':
        return 'bg-danger';
      default:
        return 'bg-fg-faint';
    }
  };

  const formatHealthTime = (ts?: number) => {
    if (!ts) return 'Never';
    return new Date(ts).toLocaleString();
  };

  if (loading) {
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
                const config = (() => {
                  try {
                    return JSON.parse(provider.configJson ?? '{}') as {
                      harness?: string;
                      harnessSettings?: { executable?: string; model_provider?: string };
                    };
                  } catch {
                    return {};
                  }
                })();
                const eligible = Object.entries(OXAP_HARNESSES).filter(([, row]) =>
                  (row.providers as readonly string[]).includes(provider.providerId)
                );
                const draft = harnessDrafts[provider.id] ?? {
                  harness: config.harness ?? 'sdk',
                  executable:
                    config.harnessSettings?.executable || provider.detectedHarnessExecutable || '',
                  modelProvider: config.harnessSettings?.model_provider,
                };
                const selectedOxap = isOxapHarness(draft.harness)
                  ? oxapHarness(draft.harness)
                  : undefined;
                const executableHarness =
                  selectedOxap ??
                  (config.harnessSettings?.executable ? eligible[0]?.[1] : undefined);
                const hasExecutableField =
                  executableHarness?.settings.includes('executable') ?? false;
                const codexExecutable = executableHarness?.adapter === 'codex';
                const hasModelProviderField =
                  executableHarness !== undefined && provider.providerId === 'deepseek';
                const copilotExecutable = executableHarness?.adapter === 'acp';
                const executableName = codexExecutable
                  ? 'codex'
                  : copilotExecutable
                    ? 'copilot'
                    : 'dsh';
                const executableLabel = codexExecutable
                  ? 'Codex CLI path'
                  : copilotExecutable
                    ? 'Copilot CLI path'
                    : 'DeepSeek harness path';
                const installedHub = hubBinary ?? globalSettings.value?.oxapHub;
                const isExpanded = expandedId === provider.id;
                const isPending = pendingId === provider.id;
                const isCustom = provider.kind === 'custom_endpoint';
                const auth = provider.authStatus;
                const isAuthenticated = provider.available || auth?.isAuthenticated;
                const needsRefresh = auth?.needsRefresh;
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
                      <div class="px-4 pb-4 border-t border-white/[0.06] space-y-4">
                        {eligible.length > 0 && (
                          <div class="pt-3 space-y-2">
                            <label class="block text-sm">
                              Client
                              <select
                                aria-label="Client"
                                value={draft.harness}
                                onChange={(e) =>
                                  setHarnessDrafts((prev) => ({
                                    ...prev,
                                    [provider.id]: { ...draft, harness: e.currentTarget.value },
                                  }))
                                }
                                class="block w-full bg-bg border border-line rounded px-2 py-1.5"
                              >
                                <option value="sdk">Claude Code</option>
                                {eligible.map(([id, row]) => (
                                  <option value={id}>{row.label}</option>
                                ))}
                              </select>
                            </label>
                            {hasExecutableField && executableHarness && (
                              <label class="block text-sm">
                                {executableLabel}
                                <input
                                  aria-label={executableLabel}
                                  placeholder={`Absolute path to ${executableName}`}
                                  value={draft.executable}
                                  onInput={(e) =>
                                    setHarnessDrafts((prev) => ({
                                      ...prev,
                                      [provider.id]: {
                                        ...draft,
                                        executable: e.currentTarget.value,
                                      },
                                    }))
                                  }
                                  class="block w-full bg-bg border border-line rounded px-2 py-1.5"
                                />
                                <span class="block text-xs text-fg-muted">
                                  Use the absolute path returned by{' '}
                                  <code>which {executableName}</code>.
                                </span>
                              </label>
                            )}
                            {hasModelProviderField && (
                              <label class="block text-sm">
                                Model provider (optional)
                                <input
                                  placeholder="opencode-go"
                                  value={draft.modelProvider ?? ''}
                                  onInput={(e) =>
                                    setHarnessDrafts((prev) => ({
                                      ...prev,
                                      [provider.id]: {
                                        ...draft,
                                        modelProvider: e.currentTarget.value,
                                      },
                                    }))
                                  }
                                  class="block w-full bg-bg border border-line rounded px-2 py-1.5"
                                />
                                <span class="block text-xs text-fg-muted">
                                  Leave blank for the official DeepSeek endpoint. OpenCode Go uses{' '}
                                  <code>OPENCODE_API_KEY</code> from the daemon environment.
                                </span>
                              </label>
                            )}
                            {selectedOxap && (
                              <div class="text-sm">
                                <p>OXAP installation</p>
                                {installedHub ? (
                                  <dl class="mt-1 space-y-1 text-xs text-fg-muted break-all">
                                    <div>
                                      <dt class="inline">Path: </dt>
                                      <dd class="inline">{installedHub.path}</dd>
                                    </div>
                                    <div>
                                      <dt class="inline">Version: </dt>
                                      <dd class="inline">{installedHub.version}</dd>
                                    </div>
                                    <div>
                                      <dt class="inline">SHA-256: </dt>
                                      <dd class="inline">{installedHub.sha256}</dd>
                                    </div>
                                  </dl>
                                ) : (
                                  <p class="text-xs text-fg-muted">OXAP is not installed</p>
                                )}
                              </div>
                            )}
                            {(selectedOxap || hasExecutableField) && (
                              <p class="text-xs text-fg-muted">
                                Saving restarts OXAP and interrupts active chats using OXAP clients.
                              </p>
                            )}
                            <Button
                              size="sm"
                              variant="primary"
                              disabled={isPending}
                              onClick={() =>
                                void saveHarness(
                                  provider,
                                  draft,
                                  hasExecutableField,
                                  hasModelProviderField
                                )
                              }
                            >
                              Save client
                            </Button>
                          </div>
                        )}
                        <div class="pt-3 space-y-2">
                          <h5 class="text-xs font-semibold uppercase tracking-wider text-fg-muted mb-2">
                            Authentication
                          </h5>
                          {(provider.authType === 'api_key' ||
                            provider.providerId === 'anthropic') && (
                            <div class="flex gap-2">
                              <input
                                type="password"
                                placeholder={isAuthenticated ? 'Update API key' : 'Enter API key'}
                                value={apiKeys[provider.id] ?? ''}
                                onInput={(e) =>
                                  setApiKeys((prev) => ({
                                    ...prev,
                                    [provider.id]: e.currentTarget.value,
                                  }))
                                }
                                class="flex-1 min-w-0 bg-bg border border-line rounded px-2 py-1.5 text-sm text-fg focus:outline-none focus:border-accent font-mono"
                              />
                              <Button
                                size="sm"
                                variant="primary"
                                onClick={() => handleUpdateApiKey(provider)}
                                loading={isPending}
                                disabled={isPending}
                              >
                                {isAuthenticated ? 'Update key' : 'Set key'}
                              </Button>
                            </div>
                          )}
                          {(provider.authType === 'oauth' ||
                            provider.providerId === 'anthropic') && (
                            <div class="flex gap-2">
                              {needsRefresh && (
                                <Button
                                  size="sm"
                                  variant="warning"
                                  onClick={() => handleOAuthRefresh(provider)}
                                  loading={isPending}
                                  disabled={isPending}
                                >
                                  Refresh Login
                                </Button>
                              )}
                              {(isAuthenticated || needsRefresh) &&
                                auth?.credentialSource !== 'inherited' && (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() => handleOAuthLogout(provider)}
                                    loading={isPending}
                                    disabled={isPending}
                                  >
                                    Logout
                                  </Button>
                                )}
                              {(!isAuthenticated || provider.providerId === 'anthropic') && (
                                <Button
                                  size="sm"
                                  variant="primary"
                                  onClick={() => handleOAuthLogin(provider)}
                                  loading={isPending}
                                  disabled={isPending}
                                >
                                  Login
                                </Button>
                              )}
                            </div>
                          )}
                          {provider.authType === 'none' && provider.providerId !== 'anthropic' && (
                            <p class="text-xs text-fg-faint">No authentication required.</p>
                          )}
                        </div>

                        {isCustom && provider.baseUrl && (
                          <div>
                            <h5 class="text-xs font-semibold uppercase tracking-wider text-fg-muted mb-1">
                              Configuration
                            </h5>
                            <div class="text-xs text-fg-faint font-mono">{provider.baseUrl}</div>
                          </div>
                        )}

                        {provider.providerId === 'kimi' && !isCustom && (
                          <div>
                            <label
                              for={`kimi-region-${provider.id}`}
                              class="block text-xs font-semibold uppercase tracking-wider text-fg-muted mb-2"
                            >
                              Region
                            </label>
                            <div class="flex gap-2 items-center">
                              <select
                                id={`kimi-region-${provider.id}`}
                                value={kimiRegions[provider.id] ?? 'china'}
                                onChange={(e) =>
                                  setKimiRegions((prev) => ({
                                    ...prev,
                                    [provider.id]: e.currentTarget.value as 'china' | 'global',
                                  }))
                                }
                                class="flex-1 min-w-0 bg-bg border border-line rounded px-2 py-1.5 text-sm text-fg focus:outline-none focus:border-accent"
                              >
                                <option value="china">{KIMI_REGION_LABELS.china}</option>
                                <option value="global">{KIMI_REGION_LABELS.global}</option>
                              </select>
                              <Button
                                size="sm"
                                variant="primary"
                                onClick={() => handleUpdateKimiRegion(provider)}
                                loading={isPending}
                                disabled={
                                  isPending ||
                                  (kimiRegions[provider.id] ?? 'china') === readKimiRegion(provider)
                                }
                              >
                                Save
                              </Button>
                            </div>
                            <p class="text-[11px] text-fg-faint mt-1">
                              Switching region changes the upstream base URL — use the endpoint that
                              matches your Kimi account.
                            </p>
                          </div>
                        )}

                        {!isCustom && (
                          <ProviderModels
                            provider={provider}
                            onSaved={() => loadProviders(false)}
                          />
                        )}

                        <div>
                          <h5 class="text-xs font-semibold uppercase tracking-wider text-fg-muted mb-2">
                            Health
                          </h5>
                          <div class="flex items-center gap-3">
                            <div class="flex items-center gap-1.5">
                              <div
                                class={`w-2 h-2 rounded-full ${healthDotClass(provider.healthStatus)}`}
                              />
                              <span class="text-xs text-fg-soft capitalize">
                                {provider.healthStatus}
                              </span>
                            </div>
                            <span class="text-xs text-fg-faint">
                              Last checked: {formatHealthTime(provider.lastHealthCheckAt)}
                            </span>
                            <Button
                              size="xs"
                              variant="secondary"
                              onClick={() => handleTest(provider)}
                              loading={isPending}
                              disabled={isPending}
                            >
                              Test connection
                            </Button>
                          </div>
                        </div>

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
                          {isCustom && (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => handleEditCustom(provider)}
                              disabled={isPending}
                            >
                              Edit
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
