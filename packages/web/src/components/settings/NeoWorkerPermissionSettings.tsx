import { useState } from 'preact/hooks';
import {
  NEO_WORKER_PERMISSION_MODES,
  neoWorkerPermissionMode,
  type NeoWorkerPermissionMode,
  WORKER_SANDBOX_MODES,
  type WorkerSandboxMode,
} from '@hyperneo/shared/types/settings';
import {
  PERMISSION_MODE_LABELS,
  WORKER_SANDBOX_LABELS,
} from '@hyperneo/shared/types/permission-labels';
import { globalSettings } from '../../lib/state.ts';
import { updateGlobalSettings } from '../../lib/api-helpers.ts';
import { toast } from '../../lib/toast.ts';
import { SettingsRow, SettingsToggle } from './SettingsSection.tsx';

const SANDBOX_EFFECT: Record<WorkerSandboxMode, string> = {
  off: 'Workers can write files anywhere.',
  always: 'Workers can write only inside their work folder.',
  'on-demand':
    'Workers on untrusted code, such as pull requests from forks, can write only inside their work folder.',
};

function useSaveWorkerSettings() {
  const [saving, setSaving] = useState(false);
  const save = async (updates: Parameters<typeof updateGlobalSettings>[0]) => {
    setSaving(true);
    try {
      await updateGlobalSettings(updates);
    } catch {
      toast.error('Failed to update worker settings');
    } finally {
      setSaving(false);
    }
  };
  return { saving, save };
}

export function WorkerRows() {
  const settings = globalSettings.value;
  const neo = settings?.neo;
  const { saving, save } = useSaveWorkerSettings();
  if (!settings) return null;
  const permission = neoWorkerPermissionMode(neo);
  const sandbox = settings.workerSandbox ?? 'off';
  return (
    <>
      <SettingsRow
        label="Claude Code permissions"
        description="What Claude Code workers may do without asking. Codex workers never ask."
      >
        <select
          aria-label="Claude Code permissions"
          class="st-select"
          value={permission}
          disabled={saving}
          onChange={({ currentTarget }) =>
            save({
              neo: {
                ...neo,
                workerPermissionMode: currentTarget.value as NeoWorkerPermissionMode,
              },
            })
          }
        >
          {NEO_WORKER_PERMISSION_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {mode === permission && !neo?.workerPermissionMode
                ? `${PERMISSION_MODE_LABELS[mode]} (default)`
                : PERMISSION_MODE_LABELS[mode]}
            </option>
          ))}
        </select>
      </SettingsRow>
      <SettingsRow label="Worker sandbox" description={SANDBOX_EFFECT[sandbox]}>
        <select
          aria-label="Worker sandbox"
          class="st-select"
          value={sandbox}
          disabled={saving}
          onChange={({ currentTarget }) =>
            save({ workerSandbox: currentTarget.value as WorkerSandboxMode })
          }
        >
          {WORKER_SANDBOX_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {WORKER_SANDBOX_LABELS[mode]}
            </option>
          ))}
        </select>
      </SettingsRow>
    </>
  );
}

export function DesktopObservationRow() {
  const settings = globalSettings.value;
  const { saving, save } = useSaveWorkerSettings();
  if (!settings) return null;
  return (
    <SettingsRow
      label="Shorten older screen captures"
      description="Keeps long tasks on custom endpoints smaller. The newest capture and the latest failure stay in full; older ones shrink to one line."
    >
      <SettingsToggle
        aria-label="Shorten older screen captures"
        checked={settings.desktopObservationCollapse === true}
        disabled={saving}
        onChange={(checked) => save({ desktopObservationCollapse: checked })}
      />
    </SettingsRow>
  );
}
