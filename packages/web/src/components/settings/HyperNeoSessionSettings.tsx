import { useEffect, useState } from 'preact/hooks';
import type { PermissionMode, SettingSource } from '@hyperneo/shared';
import { PERMISSION_MODE_LABELS } from '@hyperneo/shared/types/permission-labels';
import { updateGlobalSettings } from '../../lib/api-helpers.ts';
import { globalSettings } from '../../lib/state.ts';
import { toast } from '../../lib/toast.ts';
import {
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsToggle,
} from './SettingsSection.tsx';

const SETTING_SOURCES: { source: SettingSource; label: string; path: string }[] = [
  { source: 'user', label: 'User settings', path: '~/.claude/settings.json' },
  { source: 'project', label: 'Project settings', path: '.claude/settings.json' },
  { source: 'local', label: 'Local settings', path: '.claude/settings.local.json' },
];

const PERMISSION_MODE_OPTIONS = [
  { value: 'default', label: `${PERMISSION_MODE_LABELS.bypassPermissions} (default)` },
  { value: 'acceptEdits', label: PERMISSION_MODE_LABELS.acceptEdits },
  { value: 'plan', label: PERMISSION_MODE_LABELS.plan },
];

function permissionModeOptions(saved: string) {
  if (PERMISSION_MODE_OPTIONS.some((option) => option.value === saved))
    return PERMISSION_MODE_OPTIONS;
  const name = PERMISSION_MODE_LABELS[saved as PermissionMode] ?? saved;
  const label = saved === 'bypassPermissions' ? `${name} (saved)` : `${name} (older setting)`;
  return [...PERMISSION_MODE_OPTIONS, { value: saved, label }];
}

export function SessionPermissionRow() {
  const saved = globalSettings.value?.permissionMode ?? 'default';
  const [mode, setMode] = useState<PermissionMode>(saved);
  const [isUpdating, setIsUpdating] = useState(false);
  useEffect(() => setMode(saved), [saved]);

  const change = async (value: string) => {
    const next = value as PermissionMode;
    setMode(next);
    setIsUpdating(true);
    try {
      await updateGlobalSettings({ permissionMode: next });
    } catch {
      toast.error('Failed to update permission mode');
      setMode(saved);
    } finally {
      setIsUpdating(false);
    }
  };

  return (
    <SettingsRow label="Permissions" description="What it may do without asking.">
      <SettingsSelect
        value={mode}
        onChange={change}
        options={permissionModeOptions(mode)}
        disabled={isUpdating}
      />
    </SettingsRow>
  );
}

export function SettingSourcesSettings() {
  const settings = globalSettings.value;
  const [sources, setSources] = useState<SettingSource[]>(
    settings?.settingSources ?? ['user', 'project', 'local']
  );
  const [isUpdating, setIsUpdating] = useState(false);
  useEffect(() => {
    if (settings) setSources(settings.settingSources ?? ['user', 'project', 'local']);
  }, [settings]);

  const toggle = async (source: SettingSource) => {
    const next = sources.includes(source)
      ? sources.filter((item) => item !== source)
      : [...sources, source];
    setSources(next);
    setIsUpdating(true);
    try {
      await updateGlobalSettings({ settingSources: next });
    } catch {
      toast.error('Failed to update setting sources');
      setSources(settings?.settingSources ?? ['user', 'project', 'local']);
    } finally {
      setIsUpdating(false);
    }
  };

  return (
    <SettingsSection
      title="Claude settings files"
      description="Which of these files HyperNeo sessions read."
    >
      <SettingsGroup>
        {SETTING_SOURCES.map(({ source, label, path }) => (
          <SettingsRow key={source} label={label} description={path}>
            <SettingsToggle
              aria-label={label}
              checked={sources.includes(source)}
              onChange={() => toggle(source)}
              disabled={isUpdating}
            />
          </SettingsRow>
        ))}
      </SettingsGroup>
    </SettingsSection>
  );
}
