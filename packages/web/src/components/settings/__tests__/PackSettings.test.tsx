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
import { DelegationSettings } from '../PackSettings.tsx';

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
  signIn: field(['Signing in', '登录账号'], {
    self: ['User signs in', '用户自己登录'],
    saved: ["Neo uses the user's saved passwords", 'Neo 用用户保存的密码登录'],
  }),
  verificationCodes: field(['Verification codes', '验证码'], {
    self: ['User enters them', '用户自己输入'],
    ask: ['Neo asks the user for the code in chat', 'Neo 在聊天里问用户要验证码'],
  }),
  formFill: field(['Filling in forms', '填写表单'], {
    ask: ['Neo asks the user first', 'Neo 先问用户'],
    fill: ['Neo fills them in', 'Neo 直接填写'],
  }),
  payment: field(['Payments', '付款'], {
    self: ['User pays', '用户自己付款'],
    fillStop: ['Neo fills it in, user presses Pay', 'Neo 填好，用户点付款'],
    confirmed: ['Neo pays after the user approves', '用户批准后 Neo 付款'],
  }),
  commitments: field(['Sending, booking and canceling', '发送、预订和取消'], {
    ask: ['Neo asks the user first', 'Neo 先问用户'],
    direct: ['Neo gets it ready, user approves', 'Neo 准备好，用户来批准'],
  }),
  humanStep: field(['When Neo needs the user', '需要用户动手时'], {
    computer: ['User can use a computer', '可以用电脑'],
    phoneOnly: ['Phone only', '只用手机'],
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
  const ui = within(await screen.findByRole('region', { name: 'What Neo may do for the user' }));
  await waitFor(() => expect(ui.queryByText('Loading…')).toBeNull());
  return ui;
}

test('shows delegation with the conservative unsaved defaults as the selected choices', async () => {
  const ui = await page();
  expect(ui.getAllByRole('combobox')).toHaveLength(6);
  expect(ui.getAllByRole('combobox').map((select) => (select as HTMLSelectElement).value)).toEqual([
    'self',
    'self',
    'ask',
    'self',
    'ask',
    'computer',
  ]);
  expect(ui.getAllByRole('option')).toHaveLength(13);
  expect(ui.queryByText(/Default/)).toBeNull();
  expect(writes()).toHaveLength(0);
});

test('a human choice writes and reads back only the selected global delegation preference', async () => {
  const ui = await page();
  fireEvent.change(ui.getByRole('combobox', { name: 'Payments' }), {
    target: { value: 'fillStop' },
  });
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'pack.preferences.get',
      input: { pack: 'delegation', scope, key: 'payment' },
    })
  );
  expect(writes().map(([, call]) => call.input)).toEqual([
    { pack: 'delegation', scope, key: 'payment', value: 'fillStop' },
  ]);
  await waitFor(() =>
    expect((ui.getByRole('combobox', { name: 'Payments' }) as HTMLSelectElement).disabled).toBe(
      false
    )
  );
  expect((ui.getByRole('combobox', { name: 'Payments' }) as HTMLSelectElement).value).toBe(
    'fillStop'
  );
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
  fireEvent.change(ui.getByRole('combobox', { name: 'Payments' }), {
    target: { value: 'confirmed' },
  });
  expect((await ui.findByRole('alert')).textContent).toBe('Human setting refused');
  expect((ui.getByRole('combobox', { name: 'Payments' }) as HTMLSelectElement).value).toBe('self');
});

test('does not claim a save when the exact global value fails readback', async () => {
  const ui = await page();
  const normal = request.getMockImplementation()!;
  request.mockImplementation((method, call) =>
    call.name === 'pack.preferences.get' ? { preference: null } : normal(method, call)
  );
  fireEvent.change(ui.getByRole('combobox', { name: 'Signing in' }), {
    target: { value: 'saved' },
  });
  expect(await ui.findByRole('alert')).toBeTruthy();
  expect((ui.getByRole('combobox', { name: 'Signing in' }) as HTMLSelectElement).value).toBe(
    'self'
  );
});

test('shows Chinese field names and choices', async () => {
  applyLanguage('zh-Hans');
  render(<DelegationSettings />);
  const ui = within(await screen.findByRole('region', { name: 'Neo 可以替用户做什么' }));
  await waitFor(() => expect(ui.getAllByRole('combobox')).toHaveLength(6));
  expect(ui.getByRole('combobox', { name: '需要用户动手时' })).toBeTruthy();
  expect(ui.getByRole('option', { name: '只用手机' })).toBeTruthy();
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
