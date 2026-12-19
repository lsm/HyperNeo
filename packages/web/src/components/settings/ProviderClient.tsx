import type { GlobalSettings, GlobalSystemSnapshot } from '@hyperneo/shared';
import { GLOBAL_SYSTEM_SNAPSHOT_REQUEST, STATE_CHANNELS } from '@hyperneo/shared';
import { OXAP_HARNESSES, isOxapHarness, oxapHarness } from '@hyperneo/shared/types/oxap-harnesses';
import { useState } from 'preact/hooks';
import { connectionManager } from '../../lib/connection-manager.ts';
import { invokeOperation, requireAccepted } from '../../lib/operations.ts';
import { globalSettings } from '../../lib/state.ts';
import { toast } from '../../lib/toast.ts';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/Button.tsx';
import { FORM_CONTROL_CLASS } from '../ui/FormField.tsx';
import { type HarnessConfig, readProviderConfig } from './provider-config.ts';
import type { EnrichedProvider } from './provider-status.ts';
import { SettingsGroup, SettingsRow, SettingsSection } from './SettingsSection.tsx';

const EXECUTABLES: Record<string, { name: string; label: string }> = {
  codex: { name: 'codex', label: 'Codex CLI path' },
  acp: { name: 'copilot', label: 'Copilot CLI path' },
};
const DEEPSEEK_EXECUTABLE = { name: 'dsh', label: 'DeepSeek harness path' };

export function ProviderClient({
  provider,
  onSaved,
}: {
  provider: EnrichedProvider;
  onSaved: () => Promise<void>;
}) {
  const config = readProviderConfig(provider) as HarnessConfig;
  const [edited, setEdited] = useState<{
    harness?: string;
    executable?: string;
    modelProvider?: string;
  }>({});
  const [installed, setInstalled] = useState<GlobalSettings['oxapHub']>();
  const [saving, setSaving] = useState(false);

  const clients = Object.entries(OXAP_HARNESSES).filter(([, row]) =>
    (row.providers as readonly string[]).includes(provider.providerId)
  );
  if (clients.length === 0) return null;

  const harness = edited.harness ?? config.harness ?? 'sdk';
  const executable =
    edited.executable ??
    (config.harnessSettings?.executable || provider.detectedHarnessExecutable || '');
  const modelProvider = edited.modelProvider ?? config.harnessSettings?.model_provider;
  const oxap = isOxapHarness(harness) ? oxapHarness(harness) : undefined;
  const runner = oxap ?? (config.harnessSettings?.executable ? clients[0][1] : undefined);
  const needsExecutable = runner?.settings.includes('executable') ?? false;
  const needsModelProvider = runner !== undefined && provider.providerId === 'deepseek';
  const program = EXECUTABLES[runner?.adapter ?? ''] ?? DEEPSEEK_EXECUTABLE;
  const hub = installed ?? globalSettings.value?.oxapHub;

  const save = async () => {
    setSaving(true);
    try {
      const connection = connectionManager.getHubIfConnected();
      if (!connection) throw new Error('Not connected');
      requireAccepted(
        await invokeOperation(
          connection,
          'oxap.settings.save',
          {
            providerId: provider.providerId,
            harness,
            settings: {
              ...(needsExecutable ? { executable } : {}),
              ...(needsModelProvider && modelProvider !== undefined
                ? { model_provider: modelProvider.trim() }
                : {}),
            },
          },
          { timeout: 300_000 }
        )
      );
      await onSaved();
      setEdited({});
      try {
        const snapshot = await connection.request<GlobalSystemSnapshot>(
          STATE_CHANNELS.GLOBAL_SNAPSHOT,
          GLOBAL_SYSTEM_SNAPSHOT_REQUEST
        );
        setInstalled(snapshot.settings?.settings?.oxapHub);
      } catch {
        toast.warning('Client saved. Could not refresh OXAP installation details.');
      }
      toast.success('Client saved');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not save client');
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsSection title="Client" description="The program that runs this provider's sessions.">
      <SettingsGroup>
        <SettingsRow label="Run sessions with">
          <select
            aria-label="Client"
            value={harness}
            onChange={(event) => setEdited({ ...edited, harness: event.currentTarget.value })}
            class="st-select"
          >
            <option value="sdk">Claude Code</option>
            {clients.map(([id, row]) => (
              <option key={id} value={id}>
                {row.label}
              </option>
            ))}
          </select>
        </SettingsRow>
        {needsExecutable && (
          <SettingsRow
            label={program.label}
            description={`The full path that "which ${program.name}" prints.`}
            layout="stacked"
          >
            <input
              aria-label={program.label}
              placeholder={`Absolute path to ${program.name}`}
              value={executable}
              onInput={(event) => setEdited({ ...edited, executable: event.currentTarget.value })}
              class={cn(FORM_CONTROL_CLASS, 'font-mono')}
            />
          </SettingsRow>
        )}
        {needsModelProvider && (
          <SettingsRow
            label="Model provider"
            description="Leave empty for DeepSeek itself. OpenCode Go reads OPENCODE_API_KEY from the daemon's environment."
            layout="stacked"
          >
            <input
              aria-label="Model provider"
              placeholder="opencode-go"
              value={modelProvider ?? ''}
              onInput={(event) =>
                setEdited({ ...edited, modelProvider: event.currentTarget.value })
              }
              class={cn(FORM_CONTROL_CLASS, 'font-mono')}
            />
          </SettingsRow>
        )}
        {oxap && (
          <SettingsRow label="OXAP installation" layout="stacked">
            {hub ? (
              <dl class="space-y-1 break-all text-xs text-fg-muted">
                {[
                  ['Version', hub.version],
                  ['Path', hub.path],
                  ['SHA-256', hub.sha256],
                ].map(([term, value]) => (
                  <div key={term} class="flex gap-3">
                    <dt class="w-16 flex-shrink-0 text-fg-faint">{term}</dt>
                    <dd class="min-w-0 font-mono">{value}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p class="text-xs text-fg-muted">OXAP is not installed</p>
            )}
          </SettingsRow>
        )}
        <div class="flex items-center justify-end gap-4 px-4 py-3">
          {(oxap || needsExecutable) && (
            <p class="mr-auto text-xs text-fg-muted">
              Saving restarts OXAP and interrupts its active chats.
            </p>
          )}
          <Button size="sm" variant="secondary" onClick={() => void save()} loading={saving}>
            Save client
          </Button>
        </div>
      </SettingsGroup>
    </SettingsSection>
  );
}
