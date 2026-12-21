import type { VoiceMode, VoiceSettings as VoiceSettingsConfig } from '@hyperneo/shared';
import { useEffect, useRef, useState } from 'preact/hooks';
import { updateGlobalSettings } from '../../lib/api-helpers.ts';
import { connectionManager } from '../../lib/connection-manager.ts';
import { globalSettings } from '../../lib/state.ts';
import { toast } from '../../lib/toast.ts';
import { FORM_CONTROL_CLASS } from '../ui/FormField.tsx';
import { SettingsGroup, SettingsRow, SettingsSection, SettingsToggle } from './SettingsSection.tsx';

const DEFAULT_VOICE: VoiceSettingsConfig = {
  enabled: false,
  endpoint: '',
  streamEndpoint: '',
  model: '',
  allowInsecureTls: false,
  allowPrivateNetwork: false,
};

const PRESETS = {
  openai: {
    endpoint: 'https://api.openai.com/v1/audio/transcriptions',
    streamEndpoint: '',
    model: 'whisper-1',
    allowInsecureTls: false,
    allowPrivateNetwork: false,
  },
  local: {
    endpoint: '',
    streamEndpoint: '',
    model: '',
  },
};

function hasLiveRoute(voice: VoiceSettingsConfig): boolean {
  const protocol = voice.live?.provider ?? voice.streamProtocol ?? 'deepgram';
  if (protocol !== 'deepgram' && protocol !== 'openai-realtime') return false;
  try {
    const url = new URL((voice.live?.endpoint ?? voice.streamEndpoint)?.trim() ?? '');
    return url.protocol === 'ws:' || url.protocol === 'wss:';
  } catch {
    return false;
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function formParts(voice: VoiceSettingsConfig) {
  return {
    recorded: voice.recorded ?? {
      provider: 'openai' as const,
      endpoint: voice.endpoint,
      model: voice.model,
    },
    live: voice.live ?? {
      provider: voice.streamProtocol ?? 'deepgram',
      endpoint: voice.streamEndpoint ?? '',
    },
    speech: voice.speech ?? {
      provider: 'openai' as const,
      endpoint: '',
      model: '',
      voice: '',
    },
  };
}

function reapplyEdit(
  fresh: VoiceSettingsConfig | null,
  baseline: VoiceSettingsConfig | null,
  edited: VoiceSettingsConfig
): VoiceSettingsConfig {
  const shown = baseline ?? DEFAULT_VOICE;
  const before = { ...shown, ...formParts(shown) } as Record<string, unknown>;
  const latest = fresh ?? DEFAULT_VOICE;
  const next = { ...latest } as Record<string, unknown>;
  const latestParts = formParts(latest) as Record<string, unknown>;
  for (const [key, value] of Object.entries(edited)) {
    const old = before[key];
    if (same(value, old)) continue;
    const base = next[key] ?? latestParts[key];
    next[key] =
      value && typeof value === 'object' && old && typeof old === 'object' && base
        ? {
            ...base,
            ...Object.fromEntries(
              Object.entries(value).filter(
                ([field, part]) => !same(part, (old as Record<string, unknown>)[field])
              )
            ),
          }
        : value;
  }
  return next as unknown as VoiceSettingsConfig;
}

export function VoiceSettings() {
  const settings = globalSettings.value?.voice ?? DEFAULT_VOICE;
  const [draft, setDraft] = useState<VoiceSettingsConfig>(settings);
  const liveRoute = hasLiveRoute(settings);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [hostKeys, setHostKeys] = useState<Record<string, string>>({});
  const pendingSaveRef = useRef<Promise<void>>(Promise.resolve());
  const lastSaveFailedRef = useRef(false);
  const baselineRef = useRef<VoiceSettingsConfig | null>(globalSettings.value?.voice ?? null);
  const pendingSavesRef = useRef(0);

  useEffect(() => {
    setDraft(globalSettings.value?.voice ?? DEFAULT_VOICE);
    if (!pendingSavesRef.current) baselineRef.current = globalSettings.value?.voice ?? null;
  }, [settings]);

  const commitVoice = async (voice: VoiceSettingsConfig, baseline: VoiceSettingsConfig | null) => {
    let result = await updateGlobalSettings({ voice }, { timeout: 120_000 }, baseline);
    if (result.reason === 'voice_changed_since_edit') {
      const fresh = result.settings.voice ?? null;
      const retried = reapplyEdit(fresh, baseline, voice);
      const { hostKey: _omitHostKey, apiKey: _omitApiKey, ...display } = retried;
      setDraft(display);
      result = await updateGlobalSettings({ voice: retried }, { timeout: 120_000 }, fresh);
    }
    if (!result.success) throw new Error('Failed to save voice settings');
    baselineRef.current = result.settings.voice ?? null;
  };

  const save = async (
    next: VoiceSettingsConfig,
    options?: { silent?: boolean; successMessage?: string }
  ) => {
    const { hasApiKey: _omitHasApiKey, ...payload } = next;
    const { hostKey: _omitHostKey, ...display } = next;
    setDraft(display);
    if (next.apiKey?.trim()) {
      setDraft((d) => ({ ...d, apiKey: '' }));
    }
    if (!options?.silent) setSaving(true);
    pendingSavesRef.current += 1;
    const baseline = baselineRef.current;
    const run = async () => {
      try {
        await commitVoice(payload, baseline);
        lastSaveFailedRef.current = false;
        if (options?.successMessage) toast.success(options.successMessage);
      } catch (error) {
        setDraft(globalSettings.value?.voice ?? DEFAULT_VOICE);
        baselineRef.current = globalSettings.value?.voice ?? null;
        toast.error(error instanceof Error ? error.message : 'Failed to save voice settings');
        lastSaveFailedRef.current = true;
      } finally {
        pendingSavesRef.current -= 1;
        if (!options?.silent) setSaving(false);
      }
    };
    pendingSaveRef.current = pendingSaveRef.current.then(run, run);
    return pendingSaveRef.current;
  };

  const patch = (updates: Partial<VoiceSettingsConfig>) => {
    void save({ ...draft, ...updates });
  };

  const removeKey = async () => {
    setSaving(true);
    pendingSavesRef.current += 1;
    try {
      await commitVoice({ ...draft, hasApiKey: false, apiKey: undefined }, baselineRef.current);
      setDraft({ ...draft, hasApiKey: false, apiKey: undefined });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to remove voice key');
    } finally {
      pendingSavesRef.current -= 1;
      setSaving(false);
    }
  };

  const { recorded, live, speech } = formParts(draft);
  const hosts = [
    ...new Set(
      [
        ...(draft.enabled
          ? [
              draft.recorded?.endpoint ?? draft.endpoint,
              draft.live?.endpoint ?? draft.streamEndpoint,
            ]
          : []),
        draft.speech?.endpoint,
      ].flatMap((endpoint) => {
        try {
          const url = new URL(endpoint?.trim() ?? '');
          return url.protocol === 'https:' || url.protocol === 'wss:' ? [url.host] : [];
        } catch {
          return [];
        }
      })
    ),
  ];
  const saveHostKey = (host: string, apiKey?: string) => {
    setHostKeys((keys) => ({ ...keys, [host]: '' }));
    void save(
      { ...draft, apiKey: undefined, hostKey: { host, ...(apiKey ? { apiKey } : {}) } },
      {
        silent: true,
        successMessage: apiKey ? `Key saved for ${host}` : `No host-specific key saved for ${host}`,
      }
    );
  };

  const patchPart = (part: 'recorded' | 'live' | 'speech', field: string, value: string) => {
    const current = part === 'recorded' ? recorded : part === 'live' ? live : speech;
    const next = { ...current, [field]: value };
    const legacy =
      part === 'recorded'
        ? {
            ...(field === 'endpoint' ? { endpoint: value } : {}),
            ...(field === 'model' ? { model: value } : {}),
          }
        : part === 'live'
          ? {
              ...(field === 'endpoint' ? { streamEndpoint: value } : {}),
              ...(field === 'provider'
                ? { streamProtocol: value as VoiceSettingsConfig['streamProtocol'] }
                : {}),
            }
          : {};
    const updated = { ...draft, ...legacy, [part]: next } as VoiceSettingsConfig;
    setDraft(updated);
    return updated;
  };

  const savePartOnBlur = (part: 'recorded' | 'live' | 'speech', field: string, value: string) => {
    const current = value.trim();
    const previous =
      part === 'recorded'
        ? (settings.recorded?.[field as 'endpoint' | 'model'] ??
          settings[field as 'endpoint' | 'model'])
        : part === 'live'
          ? (settings.live?.endpoint ?? settings.streamEndpoint)
          : settings.speech?.[field as 'endpoint' | 'model' | 'voice'];
    if (current === (previous ?? '').trim()) return;
    void save(patchPart(part, field, current), { silent: true });
  };

  const applyPreset = (preset: keyof typeof PRESETS) => {
    const values = PRESETS[preset];
    patch({
      ...values,
      recorded: { provider: 'openai', endpoint: values.endpoint, model: values.model },
      live: { provider: 'deepgram', endpoint: values.streamEndpoint },
      streamProtocol: 'deepgram',
    });
  };

  const testConnection = async () => {
    if (testing) return;
    setTesting(true);
    try {
      await pendingSaveRef.current;
    } catch {}
    if (lastSaveFailedRef.current) {
      setTesting(false);
      return;
    }
    const hub = connectionManager.getHubIfConnected();
    if (!hub) {
      toast.error('Not connected');
      setTesting(false);
      return;
    }
    try {
      await hub.request('voice.testConnection', {}, { timeout: 65_000 });
      toast.success('Voice transcription connection succeeded');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Voice transcription connection failed');
    } finally {
      setTesting(false);
    }
  };

  return (
    <>
      <SettingsSection title="Voice Input">
        <SettingsGroup>
          <SettingsRow
            label="Enable voice input"
            description="Show a mic button in the composer and transcribe recorded WAV audio."
          >
            <SettingsToggle
              checked={draft.enabled}
              onChange={(enabled) => patch({ enabled })}
              disabled={saving}
            />
          </SettingsRow>
          {draft.enabled && (
            <>
              <SettingsRow
                label="Preset"
                description="Prefill endpoint and model for common backends."
              >
                <div class="flex gap-2">
                  <button
                    type="button"
                    onClick={() => applyPreset('openai')}
                    disabled={saving}
                    class="rounded-md border border-line px-2.5 py-1 text-xs text-fg-soft transition-colors hover:bg-fill-soft hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    OpenAI
                  </button>
                  <button
                    type="button"
                    onClick={() => applyPreset('local')}
                    disabled={saving}
                    class="rounded-md border border-line px-2.5 py-1 text-xs text-fg-soft transition-colors hover:bg-fill-soft hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Local / custom
                  </button>
                </div>
              </SettingsRow>

              <SettingsRow label="Transcription service" layout="stacked">
                <select
                  aria-label="Transcription service"
                  value={recorded.provider}
                  disabled={saving}
                  onChange={(event) =>
                    void save(patchPart('recorded', 'provider', event.currentTarget.value))
                  }
                  class={FORM_CONTROL_CLASS}
                >
                  <option value="openai">OpenAI compatible</option>
                  <option value="deepgram">Deepgram</option>
                </select>
              </SettingsRow>

              <SettingsRow
                label="Transcription endpoint"
                description="Full HTTP or HTTPS URL for batch transcription. Used exactly as entered."
                layout="stacked"
              >
                <input
                  type="url"
                  aria-label="Transcription endpoint"
                  value={recorded.endpoint}
                  disabled={saving}
                  onInput={(event) => patchPart('recorded', 'endpoint', event.currentTarget.value)}
                  onBlur={(event) =>
                    savePartOnBlur('recorded', 'endpoint', event.currentTarget.value)
                  }
                  placeholder="https://api.openai.com/v1/audio/transcriptions"
                  class={FORM_CONTROL_CLASS}
                />
              </SettingsRow>

              <SettingsRow
                label="Transcription model"
                description="Model names vary by backend."
                layout="stacked"
              >
                <input
                  type="text"
                  aria-label="Transcription model"
                  value={recorded.model}
                  disabled={saving}
                  onInput={(event) => patchPart('recorded', 'model', event.currentTarget.value)}
                  onBlur={(event) => savePartOnBlur('recorded', 'model', event.currentTarget.value)}
                  placeholder="whisper-1"
                  class={FORM_CONTROL_CLASS}
                />
              </SettingsRow>

              <SettingsRow label="Live transcription service" layout="stacked">
                <select
                  aria-label="Live transcription service"
                  value={live.provider}
                  disabled={saving}
                  onChange={(event) =>
                    void save(patchPart('live', 'provider', event.currentTarget.value))
                  }
                  class={FORM_CONTROL_CLASS}
                >
                  <option value="deepgram">Deepgram</option>
                  <option value="openai-realtime">OpenAI Realtime</option>
                </select>
              </SettingsRow>

              <SettingsRow
                label="Live transcription endpoint"
                description="Full WebSocket URL for live transcription. Leave empty for batch only."
                layout="stacked"
              >
                <input
                  type="url"
                  aria-label="Live transcription endpoint"
                  value={live.endpoint}
                  disabled={saving}
                  onInput={(event) => patchPart('live', 'endpoint', event.currentTarget.value)}
                  onBlur={(event) => savePartOnBlur('live', 'endpoint', event.currentTarget.value)}
                  placeholder="wss://asr.example.com/v1/listen"
                  class={FORM_CONTROL_CLASS}
                />
              </SettingsRow>

              {draft.hasApiKey && (
                <SettingsRow
                  label="Legacy API key"
                  description="Key saved for the batch endpoint using the previous settings. You can replace or remove it here."
                  layout="stacked"
                >
                  <div class="space-y-2">
                    <input
                      type="password"
                      value={draft.apiKey ?? ''}
                      disabled={saving}
                      onInput={(event) => setDraft({ ...draft, apiKey: event.currentTarget.value })}
                      onBlur={() => {
                        const apiKey = draft.apiKey?.trim();
                        if (apiKey) void save({ ...draft, apiKey }, { silent: true });
                      }}
                      placeholder="sk-..."
                      class={FORM_CONTROL_CLASS}
                    />
                    {draft.hasApiKey &&
                      !draft.apiKey &&
                      (() => {
                        const hostOf = (url: string) => {
                          try {
                            return new URL(url.trim()).host;
                          } catch {
                            return url.trim();
                          }
                        };
                        const keyScopedElsewhere =
                          draft.apiKeyEndpoint &&
                          draft.endpoint.trim() &&
                          hostOf(draft.apiKeyEndpoint) !== hostOf(draft.endpoint);
                        return (
                          <div class="flex items-center justify-between gap-3">
                            <div
                              class={
                                keyScopedElsewhere ? 'text-xs text-warning' : 'text-xs text-success'
                              }
                            >
                              {keyScopedElsewhere
                                ? 'Saved key is scoped to a different host. Re-enter it for this endpoint.'
                                : 'Key saved. Enter a new key to replace it.'}
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                void removeKey();
                              }}
                              disabled={saving}
                              class="rounded-md border border-danger/40 px-2 py-1 text-xs text-danger-soft transition-colors hover:bg-danger/10 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              Remove key
                            </button>
                          </div>
                        );
                      })()}
                  </div>
                </SettingsRow>
              )}
              <SettingsRow
                label="Test connection"
                description="Sends a short silent WAV to the backend."
              >
                <button
                  type="button"
                  onClick={() => {
                    void testConnection();
                  }}
                  disabled={testing || saving || !draft.enabled}
                  class="rounded-md bg-accent-hover px-2.5 py-1 text-xs font-medium text-accent-fg transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {testing ? 'Testing…' : 'Test connection'}
                </button>
              </SettingsRow>
            </>
          )}
        </SettingsGroup>
        {draft.enabled && (
          <details class="mt-4 rounded-xl border border-line">
            <summary class="cursor-pointer px-4 py-3 text-sm font-medium text-fg">Advanced</summary>
            <SettingsGroup>
              <SettingsRow
                label="Mode"
                description="Auto uses live transcription when a route exists and falls back to batch without a route. Batch always uses batch. Streaming can only be chosen once a live endpoint route exists."
                layout="stacked"
              >
                <select
                  aria-label="Voice mode"
                  value={draft.mode ?? 'auto'}
                  disabled={saving}
                  onChange={(event) => {
                    const mode = event.currentTarget.value as VoiceMode;
                    if (mode === 'streaming' && !liveRoute) {
                      event.currentTarget.value = draft.mode ?? 'auto';
                      toast.error('Set a supported live endpoint route before choosing streaming.');
                      return;
                    }
                    patch({ mode });
                  }}
                  class={FORM_CONTROL_CLASS}
                >
                  <option value="auto">Auto</option>
                  <option value="batch">Batch</option>
                  <option value="streaming" disabled={!liveRoute && draft.mode !== 'streaming'}>
                    Streaming{!liveRoute ? ' (needs a live endpoint route)' : ''}
                  </option>
                </select>
                {draft.mode === 'streaming' && !liveRoute && (
                  <p class="text-xs text-warning mt-2">
                    {settings.streamEndpoint?.trim()
                      ? 'The saved streaming mode has no supported live route; streaming will be refused.'
                      : 'The saved streaming mode has no live endpoint; voice falls back to batch.'}
                  </p>
                )}
              </SettingsRow>
              <SettingsRow
                label="Allow insecure TLS"
                description="Only enable for trusted self-signed local gateways."
              >
                <SettingsToggle
                  checked={draft.allowInsecureTls ?? false}
                  onChange={(allowInsecureTls) => patch({ allowInsecureTls })}
                  disabled={saving}
                />
              </SettingsRow>

              <SettingsRow
                label="Allow private/LAN endpoints"
                description="Only enable for trusted local ASR servers on private networks."
              >
                <SettingsToggle
                  checked={draft.allowPrivateNetwork ?? false}
                  onChange={(allowPrivateNetwork) => patch({ allowPrivateNetwork })}
                  disabled={saving}
                />
              </SettingsRow>
            </SettingsGroup>
          </details>
        )}
      </SettingsSection>
      <SettingsSection
        title="Spoken replies"
        description="Where Neo sends its replies to be read aloud. Works even when voice input is off."
      >
        <SettingsGroup>
          <SettingsRow label="Spoken replies service" layout="stacked">
            <select
              aria-label="Spoken replies service"
              value={speech.provider}
              disabled={saving}
              onChange={(event) =>
                void save(patchPart('speech', 'provider', event.currentTarget.value))
              }
              class={FORM_CONTROL_CLASS}
            >
              <option value="openai">OpenAI compatible</option>
              <option value="deepgram">Deepgram</option>
            </select>
          </SettingsRow>
          {(['endpoint', 'model', 'voice'] as const).map((field) => (
            <SettingsRow key={field} label={`Spoken replies ${field}`} layout="stacked">
              <input
                {...(field === 'endpoint' ? { type: 'url' as const } : { type: 'text' as const })}
                aria-label={`Spoken replies ${field}`}
                value={speech[field] ?? ''}
                disabled={saving}
                onInput={(event) => patchPart('speech', field, event.currentTarget.value)}
                onBlur={(event) => savePartOnBlur('speech', field, event.currentTarget.value)}
                class={FORM_CONTROL_CLASS}
              />
            </SettingsRow>
          ))}
        </SettingsGroup>
      </SettingsSection>
      {hosts.length > 0 && (
        <SettingsSection
          title="API keys"
          description="Saved per host and shared by every service on that host."
        >
          <SettingsGroup>
            {hosts.map((host) => (
              <SettingsRow
                key={host}
                label={`API key for ${host}`}
                layout="stacked"
                description="Optional. Saved securely for this host."
              >
                <div class="space-y-2">
                  <input
                    type="password"
                    aria-label={`API key for ${host}`}
                    value={hostKeys[host] ?? ''}
                    disabled={saving}
                    autoComplete="new-password"
                    class={FORM_CONTROL_CLASS}
                    onInput={(event) => {
                      const value = event.currentTarget.value;
                      setHostKeys((keys) => ({ ...keys, [host]: value }));
                    }}
                    onBlur={(event) => {
                      if (
                        event.relatedTarget instanceof HTMLElement &&
                        event.relatedTarget.getAttribute('aria-label') ===
                          `Remove API key for ${host}`
                      )
                        return;
                      const key = event.currentTarget.value.trim();
                      if (key) saveHostKey(host, key);
                    }}
                  />
                  <button
                    type="button"
                    aria-label={`Remove API key for ${host}`}
                    onPointerDown={(event) => event.preventDefault()}
                    disabled={saving}
                    onClick={() => saveHostKey(host)}
                    class="rounded-md border border-danger/40 px-2 py-1 text-xs text-danger-soft transition-colors hover:bg-danger/10 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Remove key
                  </button>
                </div>
              </SettingsRow>
            ))}
          </SettingsGroup>
        </SettingsSection>
      )}
    </>
  );
}
