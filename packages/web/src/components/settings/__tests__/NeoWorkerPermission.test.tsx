import { signal } from '@preact/signals';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { GlobalSettings } from '@hyperneo/shared';

const { request, updateGlobalSettings } = vi.hoisted(() => ({
  request: vi.fn(),
  updateGlobalSettings: vi.fn(async () => undefined),
}));
vi.mock('../../../lib/state.ts', () => ({
  globalSettings: signal(null),
  connectionState: signal('connected'),
}));
vi.mock('../../../lib/connection-manager', () => ({
  connectionManager: { getHubIfConnected: () => ({ request }) },
}));
vi.mock('../../../lib/api-helpers.ts', () => ({
  listProviderAuthStatus: async () => ({ providers: [] }),
  updateGlobalSettings,
}));
import { NeoWorkerPermissionSettings } from '../NeoWorkerPermissionSettings.tsx';
import { globalSettings } from '../../../lib/state.ts';

const neo = {
  standingRules: ['Keep PRs small'],
  packs: ['coding'],
  mutedSessions: ['codex::quiet'],
  autoDispatch: true,
};

function settle(workerPermissionMode?: string) {
  (globalSettings as { value: GlobalSettings | null }).value = {
    neo: { ...neo, ...(workerPermissionMode ? { workerPermissionMode } : {}) },
  } as GlobalSettings;
}

function workerSelect() {
  return screen.getByRole('combobox', { name: 'Claude worker permission' }) as HTMLSelectElement;
}

beforeEach(() => {
  updateGlobalSettings.mockClear();
  request.mockReset().mockResolvedValue({ models: [] });
});
afterEach(cleanup);

test.each([
  [undefined, 'auto', 'Auto (default)'],
  ['bypassPermissions', 'bypassPermissions', 'Allow everything (no prompts)'],
  ['auto', 'auto', 'Auto'],
  ['acceptEdits', 'acceptEdits', 'Auto-approve file edits'],
  ['default', 'default', 'Ask each time'],
])(
  'a saved %s worker permission shows a plain label and opening writes nothing',
  (saved, value, label) => {
    settle(saved);
    render(<NeoWorkerPermissionSettings />);
    const select = workerSelect();
    expect(select.value).toBe(value);
    expect(select.options[select.selectedIndex].textContent).toBe(label);
    expect([...select.options].map((option) => option.value)).toEqual([
      'bypassPermissions',
      'auto',
      'acceptEdits',
      'default',
    ]);
    expect(updateGlobalSettings).not.toHaveBeenCalled();
  }
);

test('shows no worker permission until the settings have loaded', () => {
  (globalSettings as { value: GlobalSettings | null }).value = null;
  render(<NeoWorkerPermissionSettings />);
  expect(screen.queryByRole('combobox', { name: 'Claude worker permission' })).toBeNull();
  expect(updateGlobalSettings).not.toHaveBeenCalled();
});

test('says it applies only to Claude workers Neo starts from now on', () => {
  settle();
  render(<NeoWorkerPermissionSettings />);
  expect(
    screen.getByText(
      'Claude Code workers Neo starts from now on use this mode; running sessions keep theirs.'
    )
  ).toBeTruthy();
});

test('picking a mode saves it without dropping the rest of the Neo settings', () => {
  settle('auto');
  render(<NeoWorkerPermissionSettings />);
  fireEvent.change(workerSelect(), { target: { value: 'acceptEdits' } });
  expect(updateGlobalSettings).toHaveBeenCalledWith({
    neo: { ...neo, workerPermissionMode: 'acceptEdits' },
  });
});

test('worker settings no longer list allowed Unix sockets', () => {
  settle();
  render(<NeoWorkerPermissionSettings />);
  expect(screen.queryByText('Worker Unix sockets')).toBeNull();
  expect(updateGlobalSettings).not.toHaveBeenCalled();
});

test('the worker sandbox shows off when unset and saves the chosen mode', async () => {
  settle();
  render(<NeoWorkerPermissionSettings />);
  const select = screen.getByRole('combobox', { name: 'Worker sandbox' }) as HTMLSelectElement;
  expect(select.value).toBe('off');
  expect([...select.options].map((option) => option.value)).toEqual(['off', 'always', 'on-demand']);
  expect([...select.options].map((option) => option.textContent)).toEqual([
    'Off',
    'Always',
    'On demand',
  ]);
  fireEvent.change(select, { target: { value: 'on-demand' } });
  expect(updateGlobalSettings).toHaveBeenCalledWith({ workerSandbox: 'on-demand' });
});

test('desktop observation collapse says what it does, not how it is tested', () => {
  settle();
  render(<NeoWorkerPermissionSettings />);
  expect(screen.getByText(/older ones shrink to one line/)).toBeTruthy();
  expect(screen.queryByText(/recorded desktop replay/)).toBeNull();
});

test('desktop observation collapse starts off and the switch saves the new value', () => {
  settle();
  render(<NeoWorkerPermissionSettings />);
  const box = screen.getByRole('switch', { name: 'Collapse older desktop observations' });
  expect(box.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(box);
  expect(updateGlobalSettings).toHaveBeenCalledWith({ desktopObservationCollapse: true });
});

test('a saved desktop observation collapse shows checked and can be turned off', () => {
  (globalSettings as { value: GlobalSettings | null }).value = {
    neo,
    desktopObservationCollapse: true,
  } as GlobalSettings;
  render(<NeoWorkerPermissionSettings />);
  const box = screen.getByRole('switch', { name: 'Collapse older desktop observations' });
  expect(box.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(box);
  expect(updateGlobalSettings).toHaveBeenCalledWith({ desktopObservationCollapse: false });
});
