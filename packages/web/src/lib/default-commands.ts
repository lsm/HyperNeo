import { commandRegistry, type CommandDescriptor } from './command-registry.ts';
import {
  commandPaletteModeSignal,
  commandPaletteOpenSignal,
  navSectionSignal,
  settingsSectionSignal,
} from './signals.ts';
import { navigateToSessions, navigateToSettings } from './router.ts';

function closePalette() {
  commandPaletteOpenSignal.value = false;
}

function openPalette(mode: 'commands' | 'quick-open') {
  commandPaletteModeSignal.value = mode;
  commandPaletteOpenSignal.value = true;
}

export const DEFAULT_COMMANDS: readonly CommandDescriptor[] = [
  {
    id: 'palette.open',
    label: 'Open command palette',
    category: 'help',
    description: 'Show the command palette',
    keywords: ['cmd', 'search', 'palette'],
    shortcut: { code: 'KeyK', mod: true },
    run: () => {
      openPalette('commands');
    },
  },
  {
    id: 'quickOpen.open',
    label: 'Open quick open',
    category: 'navigation',
    description: 'Jump to chats, messages, and tasks',
    keywords: ['spotlight', 'search', 'jump', 'go'],
    shortcut: { code: 'KeyP', mod: true },
    run: () => {
      openPalette('quick-open');
    },
  },
  {
    id: 'session.new',
    label: 'New session',
    category: 'session',
    description: 'Open the new chat form',
    keywords: ['create', 'chat', 'start'],
    shortcut: { code: 'KeyN', mod: true, shift: true },
    run: () => {
      closePalette();
      navigateToSessions();
    },
  },
  {
    id: 'nav.sessions',
    label: 'Go to sessions',
    category: 'navigation',
    keywords: ['chats', 'history'],
    run: () => {
      closePalette();
      navSectionSignal.value = 'chats';
      navigateToSessions();
    },
  },
  {
    id: 'nav.settings',
    label: 'Open settings',
    category: 'settings',
    keywords: ['preferences', 'config'],
    shortcut: { code: 'Comma', mod: true },
    run: () => {
      closePalette();
      navSectionSignal.value = 'settings';
      navigateToSettings();
    },
  },
  {
    id: 'settings.providers',
    label: 'Settings: Providers',
    category: 'settings',
    keywords: ['api', 'keys', 'auth'],
    run: () => {
      closePalette();
      navSectionSignal.value = 'settings';
      settingsSectionSignal.value = 'providers';
      navigateToSettings('providers');
    },
  },
  {
    id: 'settings.models',
    label: 'Settings: Sessions & Clients',
    category: 'settings',
    keywords: ['model', 'switch'],
    run: () => {
      closePalette();
      navSectionSignal.value = 'settings';
      settingsSectionSignal.value = 'sessions';
      navigateToSettings('sessions');
    },
  },
  {
    id: 'settings.skills',
    label: 'Settings: Skills',
    category: 'settings',
    keywords: ['plugins', 'commands'],
    run: () => {
      closePalette();
      navSectionSignal.value = 'settings';
      settingsSectionSignal.value = 'skills';
      navigateToSettings('skills');
    },
  },
  {
    id: 'settings.shortcuts',
    label: 'Settings: Keyboard shortcuts',
    category: 'settings',
    keywords: ['keys', 'bindings', 'hotkeys'],
    run: () => {
      closePalette();
      navSectionSignal.value = 'settings';
      settingsSectionSignal.value = 'shortcuts';
      navigateToSettings('shortcuts');
    },
  },
];

let registered = false;

export function registerDefaultCommands(): void {
  if (registered) return;
  commandRegistry.registerAll(DEFAULT_COMMANDS);
  registered = true;
}

export function _resetDefaultCommandRegistration(): void {
  registered = false;
}

registerDefaultCommands();
