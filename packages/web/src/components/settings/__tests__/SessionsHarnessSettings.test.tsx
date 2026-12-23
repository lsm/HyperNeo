import type { ComponentChildren } from 'preact';
import { signal } from '@preact/signals';
import { cleanup, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { GlobalSettings } from '@hyperneo/shared';

const { updateGlobalSettings } = vi.hoisted(() => ({
  updateGlobalSettings: vi.fn(async () => undefined),
}));
vi.mock('../PackSettings.tsx', () => ({
  DelegationSettings: () => <h2>What Neo may do for the user</h2>,
}));
vi.mock('../../../lib/state.ts', () => ({ globalSettings: signal(null) }));
vi.mock('../../../lib/api-helpers.ts', () => ({ updateGlobalSettings }));
vi.mock('../ModelsSettings.tsx', () => ({
  ModelsSettings: (slots: Record<string, ComponentChildren>) => (
    <>
      {slots.sessionRows}
      {slots.workerRows}
      {slots.children}
      {slots.desktopRows}
      {slots.advanced}
    </>
  ),
}));
vi.mock('../NeoRulesSettings.tsx', () => ({ NeoRulesSettings: () => null }));
vi.mock('../NeoMutedSessionsSettings.tsx', () => ({ NeoMutedSessionsSettings: () => null }));
vi.mock('../DriverHealthSettings.tsx', () => ({
  DriverHealthSettings: () => <h2>Worker apps</h2>,
}));

import { globalSettings } from '../../../lib/state.ts';
import { NeoModelSettings } from '../NeoModelSettings.tsx';
import { SessionsHarnessSettings } from '../SessionsHarnessSettings.tsx';

const settle = (workerSandbox?: string) => {
  (globalSettings as { value: GlobalSettings | null }).value = {
    workerSandbox,
  } as unknown as GlobalSettings;
};

beforeEach(() => settle());

afterEach(() => {
  cleanup();
  updateGlobalSettings.mockClear();
});

test('orders the sections as designed and writes nothing on open', () => {
  render(<SessionsHarnessSettings />);
  const titles = [
    'Permissions',
    'Claude Code permissions',
    'Worker sandbox',
    'Worker apps',
    'Shorten older screen captures',
    'Claude settings files',
  ].map((name) => screen.getByText(name));
  titles
    .slice(1)
    .forEach((title, index) =>
      expect(
        titles[index].compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
    );
  expect(updateGlobalSettings).not.toHaveBeenCalled();
});

test('says in one line that Codex never asks and offers no Codex control', () => {
  const { container } = render(<SessionsHarnessSettings />);
  expect(screen.getByText(/Codex workers never ask/)).toBeTruthy();
  expect(container.textContent).not.toMatch(
    /approvalPolicy|danger-full-access|step two|bypassPermissions|acceptEdits/
  );
  expect(screen.queryByRole('combobox', { name: /Codex/ })).toBeNull();
});

test.each([
  [undefined, 'Workers can write files anywhere.'],
  ['always', 'Workers can write only inside their work folder.'],
  ['on-demand', /^Workers on untrusted code/],
])('explains only the chosen sandbox mode %s', (mode, effect) => {
  settle(mode);
  render(<SessionsHarnessSettings />);
  expect(screen.getAllByText(/can write/)).toHaveLength(1);
  expect(screen.getByText(effect)).toBeTruthy();
});

test('the Neo page no longer holds worker settings or client health', () => {
  render(<NeoModelSettings />);
  expect(screen.queryByRole('combobox', { name: 'Claude Code permissions' })).toBeNull();
  expect(screen.queryByRole('combobox', { name: 'Worker sandbox' })).toBeNull();
  expect(screen.queryByText('Worker apps')).toBeNull();
});
