import { signal } from '@preact/signals';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, expect, test, vi } from 'vitest';
import type { GlobalSettings } from '@hyperneo/shared';

const { navigateToSettings, updateGlobalSettings } = vi.hoisted(() => ({
  navigateToSettings: vi.fn(),
  updateGlobalSettings: vi.fn(),
}));
vi.mock('../PackSettings.tsx', () => ({
  DelegationSettings: () => <h2>What Neo may do for you</h2>,
}));
vi.mock('../../../lib/state.ts', () => ({ globalSettings: signal(null) }));
vi.mock('../../../lib/router.ts', () => ({ navigateToSettings }));
vi.mock('../../../lib/api-helpers.ts', () => ({ updateGlobalSettings }));
vi.mock('../ModelsSettings.tsx', () => ({ ModelsSettings: () => <h2>Coordinator</h2> }));
vi.mock('../NeoRulesSettings.tsx', () => ({ NeoRulesSettings: () => <h2>Standing rules</h2> }));
vi.mock('../NeoMutedSessionsSettings.tsx', () => ({
  NeoMutedSessionsSettings: () => <h2>Muted sessions</h2>,
}));

import { globalSettings } from '../../../lib/state.ts';
import { NeoModelSettings } from '../NeoModelSettings.tsx';

const settle = (settings: unknown) => {
  (globalSettings as { value: GlobalSettings | null }).value = settings as GlobalSettings;
};

afterEach(() => {
  cleanup();
  navigateToSettings.mockClear();
});

test('orders coordinator, rules, muted sessions and related settings', () => {
  settle({});
  render(<NeoModelSettings />);
  const titles = ['Coordinator', 'Standing rules', 'Muted sessions', 'Related settings'].map(
    (name) => screen.getByText(name)
  );
  titles
    .slice(1)
    .forEach((title, index) =>
      expect(
        titles[index].compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
    );
});

test('summarises worker settings without a second control', () => {
  settle({ neo: { workerPermissionMode: 'acceptEdits' }, workerSandbox: 'always' });
  render(<NeoModelSettings />);
  expect(
    screen.getByText('Claude worker permission: Auto-approve file edits · Worker sandbox: Always')
  ).toBeTruthy();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(updateGlobalSettings).not.toHaveBeenCalled();
});

test('marks an unset worker permission and an unset sandbox by their effective values', () => {
  settle({});
  render(<NeoModelSettings />);
  expect(
    screen.getByText('Claude worker permission: Auto (default) · Worker sandbox: Off')
  ).toBeTruthy();
});

test('links to Sessions & Clients and to Coding pack settings', () => {
  settle({});
  render(<NeoModelSettings />);
  fireEvent.click(screen.getByRole('button', { name: 'Sessions & Clients →' }));
  expect(navigateToSettings).toHaveBeenLastCalledWith('sessions');
  fireEvent.click(screen.getByRole('button', { name: 'Coding pack settings →' }));
  expect(navigateToSettings).toHaveBeenLastCalledWith('coding-pack');
});

test('shows no inline merge controls in related settings', () => {
  settle({});
  render(<NeoModelSettings />);
  const related = screen
    .getByText('Watched repositories, merge rules, review reminders and GitHub checks')
    .closest('section');
  expect(related?.querySelectorAll('input, select, textarea')).toHaveLength(0);
});
