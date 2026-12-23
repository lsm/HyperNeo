import { useEffect, useState } from 'preact/hooks';
import type { ExaSettings as ExaSettingsConfig } from '@hyperneo/shared';
import { globalSettings } from '../../lib/state.ts';
import { updateGlobalSettings } from '../../lib/api-helpers.ts';
import { toast } from '../../lib/toast.ts';
import { SettingsGroup, SettingsRow, SettingsSection, SettingsToggle } from './SettingsSection.tsx';

const DEFAULT_EXA: ExaSettingsConfig = {
  enabled: false,
};

export function ExaSettings() {
  const settings = globalSettings.value?.exa ?? DEFAULT_EXA;
  const [draft, setDraft] = useState<ExaSettingsConfig>(settings);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(globalSettings.value?.exa ?? DEFAULT_EXA);
  }, [settings]);

  const save = async (next: ExaSettingsConfig) => {
    const { hasApiKey: _omitHasApiKey, apiKeyFromEnv: _omitApiKeyFromEnv, ...payload } = next;
    setDraft(next);
    if (next.apiKey?.trim()) {
      setDraft((d) => ({ ...d, apiKey: '' }));
    }
    setSaving(true);
    try {
      await updateGlobalSettings({ exa: payload }, { timeout: 120_000 });
    } catch (error) {
      setDraft(globalSettings.value?.exa ?? DEFAULT_EXA);
      toast.error(error instanceof Error ? error.message : 'Failed to save Exa settings');
    } finally {
      setSaving(false);
    }
  };

  const removeKey = async () => {
    setSaving(true);
    try {
      await updateGlobalSettings(
        { exa: { ...draft, hasApiKey: false, apiKey: undefined } },
        { timeout: 120_000 }
      );
      setDraft({ ...draft, hasApiKey: false, apiKey: undefined });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to remove Exa API key');
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsSection
      title="Web search"
      description="Some model providers cannot search the web on their own. Exa does it for them. Anthropic and GLM keep using their own search."
    >
      <SettingsGroup>
        <SettingsRow label="Use Exa">
          <SettingsToggle
            checked={draft.enabled}
            onChange={(enabled) => void save({ ...draft, enabled })}
            disabled={saving}
          />
        </SettingsRow>

        <SettingsRow
          label="API key"
          description="Get one from dashboard.exa.ai. The free tier covers typical personal use."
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
                if (apiKey) void save({ ...draft, apiKey });
              }}
              placeholder="exa-..."
              class="w-full rounded-lg border border-line bg-surface-raised px-3 py-2 text-sm text-fg-soft focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent"
            />
            {draft.hasApiKey && !draft.apiKey && draft.apiKeyFromEnv && (
              <div class="text-xs text-success">
                Key provided by the daemon&apos;s EXA_API_KEY environment variable. Unset it and
                restart the daemon to remove it.
              </div>
            )}
            {draft.hasApiKey && !draft.apiKey && !draft.apiKeyFromEnv && (
              <div class="flex items-center justify-between gap-3">
                <div class="text-xs text-success">Key saved. Enter a new key to replace it.</div>
                <button
                  type="button"
                  onClick={() => {
                    void removeKey();
                  }}
                  disabled={saving}
                  class="rounded-md border border-danger/30 px-2 py-1 text-xs text-danger-soft hover:bg-danger/10 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Remove key
                </button>
              </div>
            )}
          </div>
        </SettingsRow>
      </SettingsGroup>
    </SettingsSection>
  );
}
