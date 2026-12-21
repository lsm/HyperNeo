import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { NeoPackSetting } from '@hyperneo/shared/types/neo-snapshot';
import { applyLanguage } from '../../../lib/i18n/index.ts';

const { request, rows, connection } = vi.hoisted(() => ({
  request: vi.fn(),
  rows: [] as NeoPackSetting[],
  connection: { ready: true },
}));
vi.mock('../../../lib/connection-manager', () => ({
  connectionManager: { getHubIfConnected: () => (connection.ready ? { request } : null) },
}));
vi.mock('../CodingPackSettings.tsx', () => ({
  CodingPackSettings: () => <section aria-label="Coding pack settings">Coding controls</section>,
}));
vi.mock('../GitHubPollingSettings.tsx', () => ({
  GitHubPollingSettings: () => <section aria-label="GitHub checks">Polling controls</section>,
}));
import { DelegationSettings, PackSettings } from '../PackSettings.tsx';

const field = (
  label: readonly [string, string],
  values: Record<string, readonly [string, string]>
) => ({
  label: { en: label[0], 'zh-Hans': label[1] },
  valueLabels: Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, { en: value[0], 'zh-Hans': value[1] }])
  ),
});
const declarations = {
  signIn: field(['Who signs in?', '谁来登录？'], {
    self: ['I sign in', '我来登录'],
    saved: ['Use my saved credentials', '使用我保存的登录信息'],
  }),
  verificationCodes: field(['Who handles verification codes?', '谁来处理验证码？'], {
    self: ['I handle them', '我来处理'],
    ask: ['Ask me in chat for the code', '在聊天中问我验证码'],
  }),
  formFill: field(['May the agent fill forms?', '可以代填表单吗？'], {
    ask: ['Ask me first', '先问我'],
    fill: ['Fill forms for me', '帮我填写表单'],
  }),
  payment: field(['Who completes payments?', '谁来完成付款？'], {
    self: ['I handle payments', '付款全部由我处理'],
    fillStop: ['Fill it, I press the last button', '帮我填写，最后由我点击'],
    confirmed: ['Press after my explicit yes', '经我明确同意后点击'],
  }),
  commitments: field(['May the agent make commitments?', '可以代我作出承诺吗？'], {
    ask: ['Ask me first', '先问我'],
    direct: ['Send, book, cancel or accept for me', '直接代我发送、预订、取消或接受条款'],
  }),
  humanStep: field(['Where do I handle my step?', '需要我操作时用什么设备？'], {
    computer: ['I can use a computer', '我可以使用电脑'],
    phoneOnly: ['Send it to my phone', '只发到我的手机'],
  }),
};

const scope = { kind: 'global', key: '' } as const;
const writes = () => request.mock.calls.filter(([, call]) => call.name === 'pack.preferences.set');
beforeEach(() => {
  connection.ready = true;
  rows.length = 0;
  applyLanguage('en');
  request.mockReset().mockImplementation(async (_method, { name, input }) => {
    if (name === 'pack.preferences.list')
      return {
        preferences: rows.map((row) => ({ ...row })),
        declarations: declarations,
      };
    if (name === 'pack.preferences.get')
      return { preference: rows.find((row) => row.key === input.key) ?? null };
    const index = rows.findIndex((row) => row.key === input.key);
    if (index >= 0) rows.splice(index, 1);
    rows.push({ ...input, setBy: 'human', setAt: 1 });
    return { ok: true };
  });
});
afterEach(() => {
  cleanup();
  applyLanguage('en');
});

async function page() {
  render(<DelegationSettings />);
  const ui = within(await screen.findByRole('region', { name: 'What Neo may do for you' }));
  await waitFor(() => expect(ui.queryByText('Loading…')).toBeNull());
  return ui;
}

test('the coding pack page holds coding and GitHub settings, not delegation', () => {
  render(<PackSettings />);
  expect(screen.getByRole('region', { name: 'Coding pack settings' })).toBeTruthy();
  expect(screen.getByRole('region', { name: 'GitHub checks' })).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'What Neo may do for you' })).toBeNull();
});

test('shows delegation with conservative unsaved defaults named as defaults', async () => {
  const ui = await page();
  expect(ui.getAllByRole('combobox')).toHaveLength(6);
  expect(ui.getByRole('option', { name: 'I sign in' })).toBeTruthy();
  expect(ui.getByRole('option', { name: 'Default: I sign in' })).toBeTruthy();
  expect(ui.getByRole('option', { name: 'Fill it, I press the last button' })).toBeTruthy();
  expect(ui.getAllByText('Default', { exact: true })).toHaveLength(6);
  expect(writes()).toHaveLength(0);
});

test('a human choice writes and reads back only the selected global delegation preference', async () => {
  const ui = await page();
  fireEvent.change(ui.getByRole('combobox', { name: 'Who completes payments?' }), {
    target: { value: 'fillStop' },
  });
  await waitFor(() => expect(ui.getByText('Saved')).toBeTruthy());
  expect(writes().map(([, call]) => call.input)).toEqual([
    { pack: 'delegation', scope, key: 'payment', value: 'fillStop' },
  ]);
  expect(request).toHaveBeenCalledWith('operation.invoke', {
    name: 'pack.preferences.get',
    input: { pack: 'delegation', scope, key: 'payment' },
  });
  expect(
    (ui.getByRole('combobox', { name: 'Who completes payments?' }) as HTMLSelectElement).value
  ).toBe('fillStop');
});

test('a refusal stays visible and leaves the previous value selected', async () => {
  rows.push({ pack: 'delegation', scope, key: 'payment', value: 'self', setBy: 'human', setAt: 1 });
  const ui = await page();
  const normal = request.getMockImplementation()!;
  request.mockImplementation((method, call) =>
    call.name === 'pack.preferences.set'
      ? { ok: false, reason: 'Human setting refused' }
      : normal(method, call)
  );
  fireEvent.change(ui.getByRole('combobox', { name: 'Who completes payments?' }), {
    target: { value: 'confirmed' },
  });
  expect((await ui.findByRole('alert')).textContent).toBe('Human setting refused');
  expect(
    (ui.getByRole('combobox', { name: 'Who completes payments?' }) as HTMLSelectElement).value
  ).toBe('self');
});

test('does not claim a save when the exact global value fails readback', async () => {
  const ui = await page();
  const normal = request.getMockImplementation()!;
  request.mockImplementation((method, call) =>
    call.name === 'pack.preferences.get' ? { preference: null } : normal(method, call)
  );
  fireEvent.change(ui.getByRole('combobox', { name: 'Who signs in?' }), {
    target: { value: 'saved' },
  });
  expect(await ui.findByRole('alert')).toBeTruthy();
  expect(ui.queryByText('Saved')).toBeNull();
});

test('shows Chinese field names and choices', async () => {
  applyLanguage('zh-Hans');
  render(<DelegationSettings />);
  const ui = within(await screen.findByRole('region', { name: 'Neo 可以替你做什么' }));
  await waitFor(() => expect(ui.getAllByRole('combobox')).toHaveLength(6));
  expect(ui.getByRole('combobox', { name: '需要我操作时用什么设备？' })).toBeTruthy();
  expect(ui.getByRole('option', { name: '只发到我的手机' })).toBeTruthy();
  expect(writes()).toHaveLength(0);
});

test('a disconnected page shows a reconnect error without writing settings', async () => {
  connection.ready = false;
  render(<DelegationSettings />);
  expect((await screen.findByRole('alert')).textContent).toContain('Reconnect');
  expect(writes()).toHaveLength(0);
});

test('renders field and choice labels supplied by the pack preferences response', async () => {
  request.mockImplementation(async (_method, { name }) => {
    if (name === 'pack.preferences.list')
      return {
        preferences: [],
        declarations: {
          signIn: {
            label: { en: 'Pack-provided question', 'zh-Hans': '包提供的问题' },
            valueLabels: { self: { en: 'Pack-provided choice', 'zh-Hans': '包提供的选项' } },
          },
        },
      };
    throw new Error('Unexpected operation');
  });
  const ui = await page();
  expect(ui.getByRole('combobox', { name: 'Pack-provided question' })).toBeTruthy();
  expect(ui.getByRole('option', { name: 'Pack-provided choice' })).toBeTruthy();
});

test('shows a not-set field when its declaration has no choice labels', async () => {
  request.mockResolvedValue({
    preferences: [],
    declarations: {
      empty: { label: { en: 'Empty choices', 'zh-Hans': '空选项' }, valueLabels: {} },
    },
  });
  const ui = await page();
  expect(ui.getByRole('combobox', { name: 'Empty choices' })).toBeTruthy();
  expect(ui.getByRole('option', { name: 'Not set' })).toBeTruthy();
});

test('keeps settings usable when an older daemon returns no declarations', async () => {
  request.mockResolvedValue({ preferences: [] });
  const ui = await page();
  expect(ui.queryAllByRole('combobox')).toHaveLength(0);
});
