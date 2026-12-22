import type { SettingsSection } from '../lib/signals.ts';

export type SettingsPage = {
  id: SettingsSection;
  label: string;
  icon: string;
  accent: string;
};

export const SETTINGS_PAGES: SettingsPage[] = [
  {
    id: 'preferences',
    label: 'Preferences',
    icon: 'palette',
    accent: 'text-cat-purple bg-cat-purple/15',
  },
  { id: 'neo', label: 'Neo', icon: 'sparkle', accent: 'text-cat-cyan bg-cat-cyan/15' },
  { id: 'packs', label: 'Packs', icon: 'box', accent: 'text-cat-purple bg-cat-purple/15' },
  {
    id: 'sessions',
    label: 'Sessions',
    icon: 'server',
    accent: 'text-cat-cyan bg-cat-cyan/15',
  },
  { id: 'providers', label: 'Providers', icon: 'plug', accent: 'text-accent-soft bg-accent/15' },
  { id: 'connectors', label: 'Connectors', icon: 'link', accent: 'text-cat-cyan bg-cat-cyan/15' },
  { id: 'tools', label: 'Tools', icon: 'skills', accent: 'text-success-soft bg-success/15' },
  { id: 'devices', label: 'Devices', icon: 'phone', accent: 'text-accent-soft bg-accent/15' },
  { id: 'voice', label: 'Voice', icon: 'mic', accent: 'text-cat-rose bg-rose-500/15' },
  { id: 'usage', label: 'Usage', icon: 'chart', accent: 'text-warning bg-warning/15' },
  { id: 'shortcuts', label: 'Shortcuts', icon: 'keyboard', accent: 'text-cat-pink bg-pink-500/15' },
  { id: 'about', label: 'About', icon: 'info', accent: 'text-fg-soft bg-fill' },
];

export function settingsPageLabel(section: SettingsSection): string {
  return SETTINGS_PAGES.find((entry) => entry.id === section)?.label ?? 'Settings';
}
