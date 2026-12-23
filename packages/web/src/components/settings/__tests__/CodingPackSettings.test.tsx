import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { NeoPackSetting } from '@hyperneo/shared/types/neo-snapshot';

type Scope = NeoPackSetting['scope'];
const { request, rows } = vi.hoisted(() => ({ request: vi.fn(), rows: [] as NeoPackSetting[] }));
vi.mock('../../../lib/connection-manager', () => ({
  connectionManager: { getHubIfConnected: () => ({ request }) },
}));
import { locale } from '../../../lib/i18n/index.ts';
import { CodingPackSettings } from '../CodingPackSettings.tsx';

const same = (a: Scope, b: Scope) => a.kind === b.kind && a.key === b.key;
function seed(key: string, scope: Scope, value: unknown) {
  rows.push({ pack: 'coding', scope, key, value, setBy: 'human', setAt: 1 });
}
const global = { kind: 'global', key: '' } as const;
const repo = { kind: 'repo', key: 'acme/app' } as const;
const sets = () => request.mock.calls.filter(([, call]) => call.name === 'pack.preferences.set');

beforeEach(() => {
  rows.length = 0;
  request.mockReset().mockImplementation(async (_method, { name, input }) => {
    if (name === 'pack.preferences.list')
      return {
        preferences: rows.map((row) => ({ ...row })),
        declarations: {
          mergePolicy: {
            label: { en: 'Merge policy', 'zh-Hans': '合并规则' },
            type: { kind: 'enum' },
            default: 'human',
          },
          'wait.ci': {
            label: { en: 'Waiting for CI (minutes)', 'zh-Hans': '等待 CI（分钟）' },
            type: { kind: 'number', min: 1, max: 720 },
            default: 45,
          },
        },
      };
    if (name === 'pack.preferences.get') {
      const hit =
        rows.find((row) => row.key === input.key && same(row.scope, input.scope)) ??
        rows.find((row) => row.key === input.key && same(row.scope, global));
      return { preference: hit ?? null };
    }
    const index = rows.findIndex((row) => row.key === input.key && same(row.scope, input.scope));
    if (index >= 0) rows.splice(index, 1);
    seed(input.key, input.scope, input.value);
    return { ok: true };
  });
});
afterEach(() => {
  cleanup();
  locale.value = 'en';
});

async function page(repoName = '') {
  render(<CodingPackSettings />);
  const ui = within(await screen.findByRole('region', { name: 'Coding pack settings' }));
  if (repoName) fireEvent.input(ui.getByLabelText('Repository'), { target: { value: repoName } });
  await waitFor(() => expect(ui.queryByText('Loading…')).toBeNull());
  return ui;
}
const state = (ui: Awaited<ReturnType<typeof page>>, label: string) =>
  ui.getByRole('group', { name: label }).querySelector('[data-state]')?.textContent;

test('an empty pack shows every setting as not set, has no save buttons and focusing fields writes nothing', async () => {
  const ui = await page();
  expect(state(ui, 'Merge policy')).toBe('Not set (default)');
  expect(state(ui, 'Human sign-off paths or labels')).toBe('Not set (default)');
  expect(ui.queryByText(/Unanswered/)).toBeNull();
  expect((ui.getByRole('combobox', { name: 'Merge policy' }) as HTMLSelectElement).value).toBe('');
  expect(ui.queryByRole('group', { name: 'Review bot' })).toBeNull();
  expect(ui.queryByRole('button')).toBeNull();
  fireEvent.blur(ui.getByRole('textbox', { name: 'Human sign-off paths or labels' }));
  fireEvent.blur(ui.getByRole('textbox', { name: 'Watched repositories' }));
  fireEvent.blur(ui.getByRole('spinbutton', { name: 'Waiting for CI (minutes)' }));
  await act(async () => {});
  expect(sets()).toHaveLength(0);
});

test('a repository shows its own answers and falls back to pack global for the rest', async () => {
  seed('mergePolicy', global, 'review_bot');
  seed('reviewBot', global, 'global-bot');
  seed('humanSignoff', repo, []);
  const ui = await page('acme/app');
  expect(state(ui, 'Merge policy')).toBe('Inherited from pack global');
  expect((ui.getByRole('combobox', { name: 'Merge policy' }) as HTMLSelectElement).value).toBe(
    'review_bot'
  );
  expect(state(ui, 'Review bot')).toBe('Inherited from pack global');
  expect((ui.getByRole('textbox', { name: 'Review bot' }) as HTMLInputElement).value).toBe(
    'global-bot'
  );
  expect(state(ui, 'Human sign-off paths or labels')).toBe('Saved for acme/app');
  expect(ui.getByText('No extra human sign-off paths or labels')).toBeTruthy();
  expect(sets()).toHaveLength(0);
});

test('saving for a repository writes that scope, reads it back and leaves pack global alone', async () => {
  seed('mergePolicy', global, 'human');
  const ui = await page('acme/app');
  fireEvent.change(ui.getByRole('combobox', { name: 'Merge policy' }), {
    target: { value: 'ci_only' },
  });
  await waitFor(() => expect(state(ui, 'Merge policy')).toBe('Saved for acme/app'));
  expect(
    ui.getByRole('group', { name: 'Merge policy' }).querySelector('[data-save-status]')?.textContent
  ).toBe('Saved');
  expect(sets().map(([, call]) => call.input)).toEqual([
    { pack: 'coding', scope: repo, key: 'mergePolicy', value: 'ci_only' },
  ]);
  expect(request).toHaveBeenCalledWith('operation.invoke', {
    name: 'pack.preferences.get',
    input: { pack: 'coding', scope: repo, key: 'mergePolicy' },
  });
  expect(rows.find((row) => same(row.scope, global))?.value).toBe('human');
});

test('clearing the sign-off paths saves an explicit empty list on blur, not unset', async () => {
  const ui = await page();
  const box = ui.getByRole('textbox', { name: 'Human sign-off paths or labels' });
  fireEvent.input(box, { target: { value: '  ' } });
  fireEvent.blur(box);
  await waitFor(() =>
    expect(state(ui, 'Human sign-off paths or labels')).toBe('Saved for pack global')
  );
  expect(sets()[0][1].input).toEqual({
    pack: 'coding',
    scope: global,
    key: 'humanSignoff',
    value: [],
  });
  expect(ui.getByText('No extra human sign-off paths or labels')).toBeTruthy();
  fireEvent.input(box, { target: { value: '' } });
  fireEvent.blur(box);
  await act(async () => {});
  expect(sets()).toHaveLength(1);
});

test('the review bot saves on Enter only when the login changed', async () => {
  seed('mergePolicy', global, 'review_bot');
  seed('reviewBot', global, 'old-bot');
  const ui = await page();
  const box = ui.getByRole('textbox', { name: 'Review bot' }) as HTMLInputElement;
  box.focus();
  fireEvent.keyDown(box, { key: 'Enter' });
  await act(async () => {});
  expect(sets()).toHaveLength(0);
  fireEvent.input(box, { target: { value: ' new-bot ' } });
  box.focus();
  fireEvent.keyDown(box, { key: 'Enter' });
  await waitFor(() => expect(sets()).toHaveLength(1));
  expect(sets()[0][1].input).toEqual({
    pack: 'coding',
    scope: global,
    key: 'reviewBot',
    value: 'new-bot',
  });
});

test.each([
  [
    'a rejected value',
    async () => ({ ok: false, reason: 'Unknown setting, invalid scope or invalid value.' }),
    'Unknown setting, invalid scope or invalid value.',
  ],
  [
    'a refused caller',
    async () => {
      throw new Error('Operation pack.preferences.set is not available to this caller');
    },
    'Operation pack.preferences.set is not available to this caller',
  ],
])('%s shows the refusal and keeps the setting not set', async (_case, refuse, message) => {
  const ui = await page();
  const answer = request.getMockImplementation()!;
  request.mockImplementation((method, call) =>
    call.name === 'pack.preferences.set' ? refuse() : answer(method, call)
  );
  fireEvent.change(ui.getByRole('combobox', { name: 'Merge policy' }), {
    target: { value: 'human' },
  });
  expect((await ui.findByRole('alert')).textContent).toBe(message);
  expect(state(ui, 'Merge policy')).toBe('Not set (default)');
  expect(
    ui.getByRole('group', { name: 'Merge policy' }).querySelector('[data-save-status]')?.textContent
  ).toBe('Not saved');
});

test('switching repository drops an unsaved draft instead of saving it to the new scope', async () => {
  const ui = await page('acme/app');
  const box = ui.getByRole('textbox', {
    name: 'Human sign-off paths or labels',
  }) as HTMLTextAreaElement;
  fireEvent.input(box, { target: { value: 'docs/**' } });
  fireEvent.input(ui.getByLabelText('Repository'), { target: { value: 'other/repo' } });
  await waitFor(() => expect(ui.getByText('Editing: other/repo')).toBeTruthy());
  expect(box.value).toBe('');
});

test('the instance watch list starts empty and opening settings subscribes to nothing', async () => {
  seed('watchedRepos', global, []);
  const ui = await page();
  expect(
    (ui.getByRole('textbox', { name: 'Watched repositories' }) as HTMLTextAreaElement).value
  ).toBe('');
  expect(ui.getByText('No repositories watched.')).toBeTruthy();
  expect(sets()).toHaveLength(0);
});

test('editing the watch list saves the instance scope even while editing a repository policy', async () => {
  seed('watchedRepos', global, []);
  seed('mergePolicy', repo, 'ci_only');
  const ui = await page('acme/app');
  fireEvent.input(ui.getByRole('textbox', { name: 'Watched repositories' }), {
    target: { value: 'ACME/APP\nother/repo\nacme/app' },
  });
  fireEvent.blur(ui.getByRole('textbox', { name: 'Watched repositories' }));
  await waitFor(() =>
    expect(
      (ui.getByRole('textbox', { name: 'Watched repositories' }) as HTMLTextAreaElement).value
    ).toBe('acme/app\nother/repo')
  );
  expect(sets().map(([, call]) => call.input)).toEqual([
    { pack: 'coding', scope: global, key: 'watchedRepos', value: ['acme/app', 'other/repo'] },
  ]);
  expect(request).toHaveBeenCalledWith('operation.invoke', {
    name: 'pack.preferences.get',
    input: { pack: 'coding', scope: global, key: 'watchedRepos' },
  });
  expect(rows.find((row) => row.key === 'mergePolicy')?.value).toBe('ci_only');
});

test('clearing the watch list stores an empty list and survives reopening the page', async () => {
  seed('watchedRepos', global, ['acme/app']);
  const ui = await page();
  fireEvent.input(ui.getByRole('textbox', { name: 'Watched repositories' }), {
    target: { value: '' },
  });
  fireEvent.blur(ui.getByRole('textbox', { name: 'Watched repositories' }));
  await waitFor(() => expect(sets()).toHaveLength(1));
  await waitFor(() => expect(rows.find((row) => row.key === 'watchedRepos')?.value).toEqual([]));
  cleanup();
  const reopened = await page();
  expect(reopened.getByText('No repositories watched.')).toBeTruthy();
  expect(sets()).toHaveLength(1);
});

test('a refused watch-list edit shows the reason and preserves the saved list', async () => {
  seed('watchedRepos', global, ['acme/app']);
  const ui = await page();
  const answer = request.getMockImplementation()!;
  request.mockImplementation((method, call) =>
    call.name === 'pack.preferences.set'
      ? { ok: false, reason: 'Unknown setting, invalid scope or invalid value.' }
      : answer(method, call)
  );
  fireEvent.input(ui.getByRole('textbox', { name: 'Watched repositories' }), {
    target: { value: 'not a repository' },
  });
  fireEvent.blur(ui.getByRole('textbox', { name: 'Watched repositories' }));
  expect((await ui.findByRole('alert')).textContent).toBe(
    'Unknown setting, invalid scope or invalid value.'
  );
  expect(rows.find((row) => row.key === 'watchedRepos')?.value).toEqual(['acme/app']);
});

test('a stale watch-list save refreshes and warns instead of restoring a forgotten repository', async () => {
  seed('watchedRepos', global, ['acme/app']);
  const ui = await page();
  fireEvent.input(ui.getByRole('textbox', { name: 'Watched repositories' }), {
    target: { value: 'acme/app\nother/repo' },
  });
  rows.find((row) => row.key === 'watchedRepos')!.value = [];
  fireEvent.blur(ui.getByRole('textbox', { name: 'Watched repositories' }));
  expect((await ui.findByRole('alert')).textContent).toBe(
    'Watched repositories changed elsewhere. Review the refreshed list and save again.'
  );
  expect(sets()).toHaveLength(0);
  expect(
    (ui.getByRole('textbox', { name: 'Watched repositories' }) as HTMLTextAreaElement).value
  ).toBe('');
  expect(rows.find((row) => row.key === 'watchedRepos')?.value).toEqual([]);
  fireEvent.input(ui.getByRole('textbox', { name: 'Watched repositories' }), {
    target: { value: 'other/repo' },
  });
  fireEvent.blur(ui.getByRole('textbox', { name: 'Watched repositories' }));
  await waitFor(() => expect(sets()).toHaveLength(1));
  expect(sets()[0][1].input).toEqual({
    pack: 'coding',
    scope: global,
    key: 'watchedRepos',
    value: ['other/repo'],
  });
});

test('a wait limit shows its default, saves a repository override and refuses numbers out of range', async () => {
  const label = 'Waiting for CI (minutes)';
  const ui = await page('acme/app');
  const box = () => ui.getByRole('spinbutton', { name: label }) as HTMLInputElement;
  expect(state(ui, label)).toBe('Default');
  expect(box().value).toBe('45');
  for (const refused of ['', '0', '1.5', '721']) {
    fireEvent.input(box(), { target: { value: refused } });
    fireEvent.blur(box());
    expect(state(ui, label)).toBe('Enter a whole number from 1 to 720');
  }
  await act(async () => {});
  expect(sets()).toHaveLength(0);
  fireEvent.input(box(), { target: { value: '90' } });
  fireEvent.blur(box());
  await waitFor(() => expect(state(ui, label)).toBe('Saved for acme/app'));
  expect(sets().map(([, call]) => call.input)).toEqual([
    { pack: 'coding', scope: repo, key: 'wait.ci', value: 90 },
  ]);
  fireEvent.input(ui.getByLabelText('Repository'), { target: { value: '' } });
  expect(state(ui, label)).toBe('Default');
  expect(box().value).toBe('45');
});

test('a repository follows the pack global wait limit, in Chinese too', async () => {
  seed('wait.ci', global, 60);
  const ui = await page('acme/app');
  expect(state(ui, 'Waiting for CI (minutes)')).toBe('Inherited from pack global');
  locale.value = 'zh-Hans';
  const box = (await ui.findByRole('spinbutton', {
    name: '等待 CI（分钟）',
  })) as HTMLInputElement;
  expect(box.value).toBe('60');
  expect(state(ui, '等待 CI（分钟）')).toBe('沿用全局设置');
});

test('an older daemon that sends no range keeps the card usable without the wait limits', async () => {
  request.mockResolvedValue({
    preferences: [],
    declarations: {
      'wait.ci': { label: { en: 'Waiting for CI (minutes)', 'zh-Hans': '等待 CI（分钟）' } },
    },
  });
  const ui = await page();
  expect(ui.getByRole('combobox', { name: 'Merge policy' })).toBeTruthy();
  expect(ui.queryByText('Coding: pull request time limits')).toBeNull();
  expect(ui.queryByRole('spinbutton', { name: /Waiting for CI/ })).toBeNull();
});

test('a save that finishes after switching repository marks only the scope it wrote', async () => {
  const ui = await page('acme/app');
  const normal = request.getMockImplementation()!;
  let release = () => {};
  request.mockImplementation((method, call) =>
    call.name === 'pack.preferences.set'
      ? new Promise((resolve) => {
          release = () => resolve(normal(method, call));
        })
      : normal(method, call)
  );
  fireEvent.change(ui.getByRole('combobox', { name: 'Merge policy' }), {
    target: { value: 'ci_only' },
  });
  fireEvent.input(ui.getByLabelText('Repository'), { target: { value: 'other/repo' } });
  await act(async () => release());
  await waitFor(() => expect(sets()).toHaveLength(1));
  const mark = () =>
    ui.getByRole('group', { name: 'Merge policy' }).querySelector('[data-save-status]')
      ?.textContent ?? '';
  await waitFor(() => expect(state(ui, 'Merge policy')).toBe('Not set (default)'));
  expect(mark()).not.toContain('Saved');
  fireEvent.input(ui.getByLabelText('Repository'), { target: { value: 'acme/app' } });
  await waitFor(() => expect(mark()).toBe('Saved'));
});

test('editing only the review bot leaves an untouched sign-off field unsaved on blur', async () => {
  seed('mergePolicy', global, 'review_bot');
  const ui = await page();
  fireEvent.input(ui.getByRole('textbox', { name: 'Review bot' }), {
    target: { value: 'new-bot' },
  });
  fireEvent.blur(ui.getByRole('textbox', { name: 'Human sign-off paths or labels' }));
  await act(async () => {});
  expect(sets().filter(([, call]) => call.input.key === 'humanSignoff')).toHaveLength(0);
});

test('a select being saved is disabled until its save finishes', async () => {
  const ui = await page();
  const normal = request.getMockImplementation()!;
  let release = () => {};
  request.mockImplementation((method, call) =>
    call.name === 'pack.preferences.set'
      ? new Promise((resolve) => {
          release = () => resolve(normal(method, call));
        })
      : normal(method, call)
  );
  const select = ui.getByRole('combobox', { name: 'Merge policy' }) as HTMLSelectElement;
  fireEvent.change(select, { target: { value: 'ci_only' } });
  await waitFor(() => expect(select.disabled).toBe(true));
  await act(async () => release());
  await waitFor(() =>
    expect((ui.getByRole('combobox', { name: 'Merge policy' }) as HTMLSelectElement).disabled).toBe(
      false
    )
  );
});

test('a repository can pin values equal to what it inherits from pack global', async () => {
  seed('humanSignoff', global, ['docs/**']);
  seed('wait.ci', global, 30);
  const ui = await page('acme/app');
  const box = ui.getByRole('textbox', { name: 'Human sign-off paths or labels' });
  fireEvent.input(box, { target: { value: 'docs/**' } });
  fireEvent.blur(box);
  await waitFor(() =>
    expect(state(ui, 'Human sign-off paths or labels')).toBe('Saved for acme/app')
  );
  const wait = ui.getByRole('spinbutton', { name: 'Waiting for CI (minutes)' });
  fireEvent.input(wait, { target: { value: '30' } });
  fireEvent.blur(wait);
  await waitFor(() =>
    expect(sets().map(([, call]) => call.input)).toEqual([
      { pack: 'coding', scope: repo, key: 'humanSignoff', value: ['docs/**'] },
      { pack: 'coding', scope: repo, key: 'wait.ci', value: 30 },
    ])
  );
});

test('an untouched repository field that inherits a value saves nothing on blur', async () => {
  seed('wait.ci', global, 30);
  const ui = await page('acme/app');
  fireEvent.blur(ui.getByRole('spinbutton', { name: 'Waiting for CI (minutes)' }));
  await act(async () => {});
  expect(sets()).toHaveLength(0);
});
