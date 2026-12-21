import { t } from '../lib/i18n/index.ts';
import type { SettingsSection } from '../lib/signals.ts';
import { isCapabilitiesSection } from '../components/settings/CapabilitiesPage.tsx';
import { isConnectionsSection } from '../components/settings/ConnectionsServicesPage.tsx';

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
  {
    id: 'sessions',
    label: 'Sessions & Clients',
    icon: 'server',
    accent: 'text-cat-cyan bg-cat-cyan/15',
  },
  {
    id: 'providers',
    label: 'Connections & Services',
    icon: 'plug',
    accent: 'text-accent-soft bg-accent/15',
  },
  {
    id: 'skills',
    label: 'Capabilities',
    icon: 'skills',
    accent: 'text-success-soft bg-success/15',
  },
  { id: 'voice', label: 'Voice', icon: 'mic', accent: 'text-cat-rose bg-rose-500/15' },
  { id: 'usage', label: 'Usage', icon: 'chart', accent: 'text-warning bg-warning/15' },
  { id: 'shortcuts', label: 'Shortcuts', icon: 'keyboard', accent: 'text-cat-pink bg-pink-500/15' },
  { id: 'about', label: 'About', icon: 'info', accent: 'text-fg-soft bg-fill' },
];

export function settingsPageOf(section: SettingsSection): SettingsSection {
  if (isConnectionsSection(section)) return 'providers';
  if (isCapabilitiesSection(section)) return 'skills';
  return section;
}

export function settingsPageLabel(section: SettingsSection): string {
  const page = settingsPageOf(section);
  if (page === 'providers') return t('connections.page');
  return SETTINGS_PAGES.find((entry) => entry.id === page)?.label ?? 'Settings';
}
