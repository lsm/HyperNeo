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
import { SettingsGroup, SettingsRow, SettingsSection, SettingsToggle } from './SettingsSection.tsx';

export function NeoWorkerPermissionSettings() {
  const settings = globalSettings.value;
  const neo = settings?.neo;
  const [saving, setSaving] = useState(false);
  const effective = neoWorkerPermissionMode(neo);
  if (!settings) return null;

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

  const sandboxMode = settings.workerSandbox ?? 'off';
  return (
    <>
      <SettingsSection title="Claude Code">
        <SettingsGroup>
          <SettingsRow
            label="Claude worker permission"
            description="Claude Code workers Neo starts from now on use this mode; running sessions keep theirs."
          >
            <select
              aria-label="Claude worker permission"
              class="st-select"
              value={effective}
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
                  {mode === effective && !neo?.workerPermissionMode
                    ? `${PERMISSION_MODE_LABELS[mode]} (default)`
                    : PERMISSION_MODE_LABELS[mode]}
                </option>
              ))}
            </select>
          </SettingsRow>
        </SettingsGroup>
      </SettingsSection>
      <SettingsSection
        title="Codex"
        description="Codex workers Neo starts use these rules. They cannot be changed here."
      >
        <SettingsGroup>
          <SettingsRow label="Codex approvals" description="Codex never stops to ask you.">
            <span class="text-sm text-fg-muted">Never ask</span>
          </SettingsRow>
          <SettingsRow
            label="Codex file access"
            description={
              sandboxMode === 'off'
                ? 'Full access unless the worker sandbox below is on.'
                : 'Worker sandbox is on, so eligible workers get write limits instead.'
            }
          >
            <span class="text-sm text-fg-muted">
              {sandboxMode === 'off' ? 'Full' : 'Limited by worker sandbox'}
            </span>
          </SettingsRow>
        </SettingsGroup>
      </SettingsSection>
      <SettingsSection title="All Neo workers">
        <SettingsGroup>
          <SettingsRow
            label="Worker sandbox"
            description="Always: workers Neo starts from now on may write only inside their work folder. On demand: only starts Neo marks as untrusted, such as PRs from forks. Off: no OS sandbox."
          >
            <select
              aria-label="Worker sandbox"
              class="st-select"
              value={sandboxMode}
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
          <SettingsRow
            label="Collapse older desktop observations"
            description="Keeps long desktop tasks on custom endpoints smaller: the newest screen observation and the latest failure stay in full, and older ones shrink to one line. Applies from the next model request."
          >
            <SettingsToggle
              aria-label="Collapse older desktop observations"
              checked={settings.desktopObservationCollapse === true}
              disabled={saving}
              onChange={(checked) => save({ desktopObservationCollapse: checked })}
            />
          </SettingsRow>
        </SettingsGroup>
      </SettingsSection>
    </>
  );
}
