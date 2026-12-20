export { keepNeoOwnedSettings } from '../global-settings-patch.ts';
import { configureWorkerSandbox } from '../drivers/worker-sandbox.ts';
import { configureDesktopObservationCollapse } from '../providers/custom-endpoint-provider.ts';
import type { MessageHub } from '@hyperneo/shared';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import type { GlobalSettings, VoiceSettings } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { VOICE_CHANGED_SINCE_EDIT } from '../../storage/repositories/global-settings-writes.ts';
import { bumpProviderCatalogEpoch, clearModelsCache } from '../model-service.js';
import type { SettingsManager } from '../settings-manager.ts';
import type { Database } from '../../storage/database.ts';
import type { ProviderCredentialManager } from '../credentials/provider-credential-manager.ts';
import { withVoiceCredentialLock } from './voice-credential-lock.ts';
import { EXA_CREDENTIAL_PROVIDER_ID } from '../agent/exa-web-tools.ts';
import { assertNoToolSelectionDefaults } from '../tools/session-tool-choice.ts';
import type { NeoPack } from '../neo/pack-contract.ts';
import { refuseSecondLineRanker } from '../neo/pack-selection.ts';
import { voiceParts } from '../voice/voice-parts.ts';
import { Logger } from '../logger.ts';
import { desktopThinkingLevelRefusal } from '../session/desktop-thinking-level.ts';
import { canonicalThinkingLevel, requireThinking } from '../thinking-level-write.ts';
import type { FallbackModelEntry } from '@hyperneo/shared';

export const VOICE_CREDENTIAL_PROVIDER_ID = 'voice-transcription';
export { EXA_CREDENTIAL_PROVIDER_ID };

type GlobalSettingsUpdateInput = {
  updates: Partial<GlobalSettings>;
  voiceBaseline?: VoiceSettings | null;
};
type GlobalSettingsUpdateAdmission = { value: GlobalSettingsUpdateInput } | { reason: string };
type GlobalSettingsUpdate = (data: GlobalSettingsUpdateInput) => Promise<unknown>;

function admitThinkingLevels(data: GlobalSettingsUpdateInput): GlobalSettingsUpdateAdmission {
  const rows = (entries: FallbackModelEntry[], path: string) =>
    entries.map((entry, index) =>
      canonicalThinkingLevel(entry, (level) => {
        const field = `${path}[${index}].thinkingLevel`;
        const refusal =
          path === 'desktopControlModels' && desktopThinkingLevelRefusal(level, field);
        if (refusal) throw new Error(refusal);
        return requireThinking(level, field);
      })
    );

  try {
    const updates = { ...canonicalThinkingLevel(data.updates) };
    if (updates.judgeModel === null) updates.judgeModel = undefined;
    for (const field of ['fallbackModels', 'desktopControlModels'] as const) {
      const entries = updates[field];
      if (Array.isArray(entries)) updates[field] = rows(entries, field);
    }
    if (updates.modelFallbackMap) {
      updates.modelFallbackMap = Object.fromEntries(
        Object.entries(updates.modelFallbackMap).map(([key, entries]) => [
          key,
          rows(entries, `modelFallbackMap[${key}]`),
        ])
      );
    }
    return { value: { ...data, updates } };
  } catch (error) {
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

function admitSettingsOwnership(data: GlobalSettingsUpdateInput): GlobalSettingsUpdateAdmission {
  assertNoToolSelectionDefaults(data.updates);
  if (Object.hasOwn(data.updates, 'codexAppServerBridge')) {
    return { reason: 'Use the local hyperneo codex-setup command to change the Codex bridge.' };
  }
  return { value: data };
}

function guardGlobalSettingsUpdate(save: GlobalSettingsUpdate): GlobalSettingsUpdate {
  const update = (superpipe({ save })('settings.global.update') as PipelineAPI)
    .input(['data'])
    .pipe(admitThinkingLevels, 'data', 'result:outcome')
    .pipe(admitSettingsOwnership, 'outcome', 'result:outcome')
    .pipe('save', 'outcome', 'outcome')
    .endAsync('outcome') as GlobalSettingsUpdate;
  return async (data) => {
    const outcome = await update(data);
    if (typeof outcome === 'string') throw new Error(outcome);
    return outcome;
  };
}

function providerIdsFromAllowlistEnv(): string[] {
  const raw = process.env.HYPERNEO_PROVIDER_MODEL_ALLOWLISTS;
  if (!raw?.trim()) return [];
  return Array.from(
    new Set(
      raw
        .split(/[\n,]/)
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map((entry) => {
          const [provider, ...rest] = entry.split(':');
          return rest.length > 0 ? provider : '';
        })
        .filter(Boolean)
    )
  );
}

export async function syncProviderModelAllowlists(
  allowlists?: Record<string, string[]>
): Promise<void> {
  const previousProviderIds = providerIdsFromAllowlistEnv();
  for (const providerId of new Set([...previousProviderIds, ...Object.keys(allowlists ?? {})])) {
    bumpProviderCatalogEpoch(providerId);
  }
  applyProviderModelAllowlistsToEnv(allowlists);
  clearModelsCache();
}

export function applyProviderModelAllowlistsToEnv(allowlists?: Record<string, string[]>): void {
  if (!allowlists || Object.keys(allowlists).length === 0) {
    delete process.env.HYPERNEO_PROVIDER_MODEL_ALLOWLISTS;
    return;
  }

  const entries = Object.entries(allowlists).flatMap(([provider, models]) =>
    models
      .map((model) => model.trim())
      .filter(Boolean)
      .map((model) => `${provider}:${model}`)
  );

  if (entries.length === 0) {
    delete process.env.HYPERNEO_PROVIDER_MODEL_ALLOWLISTS;
  } else {
    process.env.HYPERNEO_PROVIDER_MODEL_ALLOWLISTS = entries.join('\n');
  }
}

export function registerSettingsHandlers(
  messageHub: MessageHub,
  settingsManager: SettingsManager,
  internalEventBus: InternalEventBus<DaemonInternalEventMap>,
  db: Database,
  credentialManager?: ProviderCredentialManager,
  installedPacks: () => readonly NeoPack[] = () => [],
  onVoiceKeySaved?: (host: string) => Promise<unknown>
) {
  configureWorkerSandbox(() => settingsManager.getGlobalSettings().workerSandbox ?? 'off');
  configureDesktopObservationCollapse(
    () => settingsManager.getGlobalSettings().desktopObservationCollapse === true
  );
  messageHub.onRequest(
    'settings.global.update',
    guardGlobalSettingsUpdate(async (data) => {
      const packs = data.updates.neo?.packs;
      const refusal = packs ? refuseSecondLineRanker(packs, installedPacks()) : null;
      if (refusal) throw new Error(refusal);
      const touchesCustomEndpoints = data.updates.customEndpoints !== undefined;
      const run = async () => {
        if (touchesCustomEndpoints) {
          const { validateCustomEndpoints } = await import('./custom-endpoint-handlers.js');
          validateCustomEndpoints(data.updates.customEndpoints, {
            allowReservedIds: new Set(
              (settingsManager.getGlobalSettings().customEndpoints ?? []).map(
                (endpoint) => endpoint.id
              )
            ),
          });
        }
        const voiceMutation: VoiceCredentialMutation = {};
        const exaMutation: VoiceCredentialMutation = {};
        const updates = prepareExaSettingsUpdate(
          await prepareGlobalSettingsUpdate(
            data.updates,
            credentialManager,
            settingsManager,
            voiceMutation
          ),
          credentialManager,
          settingsManager,
          exaMutation
        );
        const runCredentialMutations = async () => {
          const needsCredentialSnapshot = credentialManager
            ? Boolean(
                voiceMutation.storeKey ||
                  voiceMutation.remove ||
                  exaMutation.storeKey ||
                  exaMutation.remove
              )
            : false;
          const priorVoiceCredential =
            needsCredentialSnapshot && (voiceMutation.storeKey || voiceMutation.remove)
              ? ((await credentialManager?.getCredentials(
                  voiceMutation.providerId ?? VOICE_CREDENTIAL_PROVIDER_ID
                )) ?? null)
              : null;
          const priorExaCredential =
            needsCredentialSnapshot && (exaMutation.storeKey || exaMutation.remove)
              ? ((await credentialManager?.getCredentials(EXA_CREDENTIAL_PROVIDER_ID)) ?? null)
              : null;
          const { settings: result, ...rollback } = await settingsManager.updateGlobalSettingsAsync(
            updates,
            data.voiceBaseline
          );
          try {
            await applyCredentialMutation(
              voiceMutation,
              credentialManager,
              voiceMutation.providerId ?? VOICE_CREDENTIAL_PROVIDER_ID
            );
            await applyCredentialMutation(
              exaMutation,
              credentialManager,
              EXA_CREDENTIAL_PROVIDER_ID
            );
          } catch (error) {
            await settingsManager.rollbackGlobalSettingsAsync(rollback);
            if (voiceMutation.storeKey || voiceMutation.remove) {
              await restorePriorCredential(
                priorVoiceCredential,
                credentialManager,
                voiceMutation.providerId ?? VOICE_CREDENTIAL_PROVIDER_ID
              );
            }
            if (exaMutation.storeKey || exaMutation.remove) {
              await restorePriorCredential(
                priorExaCredential,
                credentialManager,
                EXA_CREDENTIAL_PROVIDER_ID
              );
            }
            throw error;
          }
          return result;
        };
        let updated: GlobalSettings;
        try {
          updated =
            voiceMutation.storeKey || voiceMutation.remove
              ? await withVoiceCredentialLock(runCredentialMutations)
              : await runCredentialMutations();
        } catch (error) {
          if (!(error instanceof Error) || error.message !== VOICE_CHANGED_SINCE_EDIT) throw error;
          return {
            success: false,
            reason: VOICE_CHANGED_SINCE_EDIT,
            settings: sanitizeGlobalSettings(
              settingsManager.getGlobalSettings(),
              credentialManager
            ),
          };
        }
        if (data.updates.providerModelAllowlists !== undefined) {
          await syncProviderModelAllowlists(data.updates.providerModelAllowlists);
        }
        if (touchesCustomEndpoints) {
          const { filterDisabledCustomEndpoints, syncCustomEndpointsToProviderTable } =
            await import('./custom-endpoint-handlers.js');
          syncCustomEndpointsToProviderTable(db, data.updates.customEndpoints ?? []);
          const endpointsToSync = filterDisabledCustomEndpoints(
            data.updates.customEndpoints ?? [],
            db
          );
          const { syncCustomEndpointProviders } = await import('../providers/factory.js');
          await syncCustomEndpointProviders(endpointsToSync);
          const { clearModelsCache } = await import('../model-service.ts');
          clearModelsCache();
        }
        publishGlobalSettings(internalEventBus, updated, credentialManager);
        if (
          voiceMutation.storeKey &&
          (data.updates.voice?.hostKey?.apiKey || data.updates.voice?.apiKey)
        ) {
          const host =
            data.updates.voice?.hostKey?.host ??
            (updated.voice?.apiKeyEndpoint && URL.canParse(updated.voice.apiKeyEndpoint)
              ? new URL(updated.voice.apiKeyEndpoint).host
              : undefined);
          if (host)
            await onVoiceKeySaved?.(host).catch((error) =>
              new Logger('Settings').warn('Voice key notification failed', error)
            );
        }
        if (touchesCustomEndpoints || data.updates.providerModelAllowlists !== undefined) {
          internalEventBus.publishAsync('providers.changed', { sessionId: 'global' });
        }

        return { success: true, settings: sanitizeGlobalSettings(updated, credentialManager) };
      };
      const { withCustomEndpointsLock } = await import('./custom-endpoint-handlers.js');
      return withCustomEndpointsLock(run);
    })
  );
}

interface VoiceCredentialMutation {
  providerId?: string;
  storeKey?: string;
  remove?: boolean;
}

async function applyCredentialMutation(
  mutation: VoiceCredentialMutation,
  credentialManager: ProviderCredentialManager | undefined,
  providerId: string
): Promise<void> {
  if (!credentialManager) return;
  if (mutation.storeKey) {
    await credentialManager.storeApiKey(providerId, mutation.storeKey);
  } else if (mutation.remove) {
    await credentialManager.removeCredentials(providerId);
  }
}

async function restorePriorCredential(
  prior: { type: string; apiKey?: string } | null | undefined,
  credentialManager: ProviderCredentialManager | undefined,
  providerId: string
): Promise<void> {
  if (!credentialManager) return;
  try {
    if (prior?.type === 'api_key' && prior.apiKey) {
      await credentialManager.storeApiKey(providerId, prior.apiKey);
    } else {
      await credentialManager.removeCredentials(providerId);
    }
  } catch {}
}

async function prepareGlobalSettingsUpdate(
  updates: Partial<GlobalSettings>,
  credentialManager: ProviderCredentialManager | undefined,
  settingsManager: SettingsManager,
  mutation: VoiceCredentialMutation
): Promise<Partial<GlobalSettings>> {
  if (!updates.voice) return updates;
  const voice = { ...updates.voice };
  const hostKey = voice.hostKey;
  delete voice.hostKey;
  const newApiKey = voice.apiKey?.trim();
  const clearRequested = voice.hasApiKey === false;
  delete voice.apiKey;
  delete voice.apiKeyEndpoint;
  delete voice.hasApiKey;

  const persistedVoice = settingsManager.getGlobalSettings().voice;

  if (hostKey) {
    if (!credentialManager) throw new Error('Credential store is not available');
    const endpoints = Object.values(voiceParts(voice)).map((part) => part?.endpoint);
    const validHost = endpoints.some((endpoint) => {
      try {
        const url = new URL(endpoint ?? '');
        return url.host === hostKey.host && (url.protocol === 'https:' || url.protocol === 'wss:');
      } catch {
        return false;
      }
    });
    const key = hostKey.apiKey?.trim();
    if (hostKey.apiKey !== undefined && !key) throw new Error('Voice key cannot be blank');
    if (key && !validHost) throw new Error('Voice key host requires a configured secure endpoint');
    const hostUrl = `https://${hostKey.host}`;
    if (!URL.canParse(hostUrl) || new URL(hostUrl).host !== hostKey.host) {
      throw new Error('Voice key host must be a valid host');
    }
    if (
      newApiKey ||
      (clearRequested && (persistedVoice?.hasApiKey || persistedVoice?.apiKey?.trim()))
    ) {
      throw new Error('Only one voice key may be changed at once');
    }
    mutation.providerId = `${VOICE_CREDENTIAL_PROVIDER_ID}:${hostKey.host}`;
    if (key) mutation.storeKey = key;
    else mutation.remove = true;
  }

  if (newApiKey) {
    if (!credentialManager) throw new Error('Credential store is not available');
    const recordedEndpoint = voiceParts(voice).recorded?.endpoint;
    if (!recordedEndpoint) {
      throw new Error('Configure the voice transcription endpoint before saving an API key');
    }
    try {
      const keyEndpoint = new URL(recordedEndpoint);
      if (keyEndpoint.protocol !== 'https:') {
        throw new Error('_protocol');
      }
    } catch (error) {
      throw new Error(
        error instanceof Error && error.message === '_protocol'
          ? 'Voice transcription API keys require an HTTPS endpoint'
          : 'Voice transcription endpoint must be a valid URL before saving an API key'
      );
    }
    voice.hasApiKey = true;
    voice.apiKeyEndpoint = normalizeEndpoint(recordedEndpoint);
    mutation.storeKey = newApiKey;
  } else if (clearRequested && persistedVoice?.hasApiKey === true) {
    mutation.remove = true;
  } else if (hostKey && persistedVoice?.apiKey?.trim()) {
    const oldEndpoint = voiceParts(persistedVoice).recorded?.endpoint ?? '';
    const newEndpoint = voiceParts(voice).recorded?.endpoint ?? '';
    const oldHost = URL.canParse(oldEndpoint) ? new URL(oldEndpoint).host : undefined;
    const newHost = URL.canParse(newEndpoint) ? new URL(newEndpoint).host : undefined;
    if (oldHost !== newHost) {
      throw new Error('Save the legacy voice key before changing the recorded host');
    }
    voice.apiKey = persistedVoice.apiKey;
    voice.hasApiKey = true;
    voice.apiKeyEndpoint = persistedVoice.apiKeyEndpoint;
  } else if (persistedVoice?.apiKey?.trim()) {
    voice.hasApiKey = true;
    voice.apiKeyEndpoint = normalizeEndpoint(voiceParts(persistedVoice).recorded?.endpoint ?? '');
    mutation.storeKey = persistedVoice.apiKey.trim();
  } else if (persistedVoice) {
    voice.hasApiKey = persistedVoice.hasApiKey;
    voice.apiKeyEndpoint = persistedVoice.apiKeyEndpoint;
  }

  return { ...updates, voice };
}

function prepareExaSettingsUpdate(
  updates: Partial<GlobalSettings>,
  credentialManager: ProviderCredentialManager | undefined,
  settingsManager: SettingsManager,
  mutation: VoiceCredentialMutation
): Partial<GlobalSettings> {
  if (!updates.exa) return updates;
  const exa = { ...updates.exa };
  const newApiKey = exa.apiKey?.trim();
  const clearRequested = exa.hasApiKey === false;
  delete exa.apiKey;
  delete exa.hasApiKey;
  delete exa.apiKeyFromEnv;

  const persistedExa = settingsManager.getGlobalSettings().exa;

  if (newApiKey) {
    if (!credentialManager) throw new Error('Credential store is not available');
    exa.hasApiKey = true;
    mutation.storeKey = newApiKey;
  } else if (clearRequested && persistedExa?.hasApiKey === true) {
    mutation.remove = true;
  } else if (persistedExa?.apiKey?.trim()) {
    exa.hasApiKey = true;
    mutation.storeKey = persistedExa.apiKey.trim();
  } else if (persistedExa) {
    exa.hasApiKey = persistedExa.hasApiKey;
  }

  return { ...updates, exa };
}

function normalizeEndpoint(endpoint: string): string {
  try {
    return new URL(endpoint).toString();
  } catch {
    return endpoint;
  }
}

export function publishGlobalSettings(
  internalEventBus: Pick<InternalEventBus<DaemonInternalEventMap>, 'publishAsync'>,
  settings: GlobalSettings,
  credentialManager?: ProviderCredentialManager
): void {
  internalEventBus.publishAsync('settings.updated', {
    namespaceId: 'global',
    settings: sanitizeGlobalSettings(settings, credentialManager),
  });
}

export function sanitizeGlobalSettings(
  settings: GlobalSettings,
  credentialManager?: ProviderCredentialManager
): GlobalSettings {
  let sanitized = settings;
  if (settings.codexAppServerBridge) {
    sanitized = { ...settings };
    delete sanitized.codexAppServerBridge;
  }
  if (sanitized.voice) {
    const voice = { ...sanitized.voice };
    const hadInlineApiKey = !!voice.apiKey?.trim();
    delete voice.apiKey;
    delete voice.hostKey;
    if (hadInlineApiKey || credentialManager) voice.hasApiKey = voice.hasApiKey ?? hadInlineApiKey;
    sanitized = { ...sanitized, voice };
  }
  if (sanitized.exa) {
    const exa = { ...sanitized.exa };
    const hadInlineApiKey = !!exa.apiKey?.trim();
    delete exa.apiKey;
    if (hadInlineApiKey || credentialManager) exa.hasApiKey = exa.hasApiKey ?? hadInlineApiKey;
    if (
      exa.hasApiKey !== true &&
      credentialManager?.hasEnvironmentCredentials(EXA_CREDENTIAL_PROVIDER_ID)
    ) {
      exa.hasApiKey = true;
      exa.apiKeyFromEnv = true;
    }
    sanitized = { ...sanitized, exa };
  }
  return sanitized;
}
