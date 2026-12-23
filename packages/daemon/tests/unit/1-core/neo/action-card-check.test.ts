import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import { describe, expect, test, vi } from 'vitest';
import {
  cardVerdict,
  checkActionCard,
  planCardCheck,
} from '../../../../src/lib/neo/action-card-check.ts';
import { readWorkerActionSnapshot } from '../../../../src/lib/desktop/worker-action.ts';
import { ACTION_CARD_LIFETIME_MS } from '../../../../src/storage/repositories/neo-matter-repository.ts';

vi.mock('../../../../src/lib/desktop/worker-action.ts', async (load) => {
  const actual = await load<typeof import('../../../../src/lib/desktop/worker-action.ts')>();
  return { ...actual, readWorkerActionSnapshot: vi.fn(actual.readWorkerActionSnapshot) };
});

const view = { origin: 'https://shop.example', fields: ['Email'], values: ['a'], section: ['Tue'] };
const snapshot = {
  window: 'Checkout',
  view,
  target: { role: 'AXButton', label: 'Confirm', at: [0, 0, 80, 20], scroll_path: [] },
  rows: [],
};
const card = (change: Partial<NeoQuestion> = {}, kind = 'step') =>
  ({
    id: 'card',
    askId: 'ask',
    state: 'open',
    createdAt: 1000,
    todoId: 'todo',
    sourceSession: { adapter: 'hyperneo', id: 'worker' },
    action: {
      kind,
      app: 'com.google.Chrome',
      summary: 'Confirm the booking',
      call: {
        tool: 'click',
        args: { pid: 1, window_id: 2, element_token: 't', ui_tree_revision: 3 },
      },
      snapshot,
    },
    ...change,
  }) as NeoQuestion;
const read = (change: object = {}) => ({
  snapshot: { ...snapshot, view: { ...view, ...change } },
  token: 't2',
  revision: 4,
  item: undefined,
  plan: {} as never,
  session: 's',
});

describe('planCardCheck', () => {
  test('retires an expired card and reads a live click card', () => {
    expect(planCardCheck(card(), 1000 + ACTION_CARD_LIFETIME_MS)).toBe('retire');
    expect(planCardCheck(card(), 2000)).toBe('read');
  });

  test.each([
    ['a held card', { heldAt: 1500 }],
    ['a card without a worker', { sourceSession: undefined }],
    ['a key press', { action: { ...card().action!, call: { tool: 'press_key', args: {} } } }],
  ])('keeps %s without reading', (_name, change) => {
    expect(planCardCheck(card(change), 2000)).toBe('keep');
  });
});

describe('cardVerdict', () => {
  test('retires a card whose page changed and keeps one that a timer changed', () => {
    expect(cardVerdict('read', card(), read({ section: ['Wed'] }))).toBe('retire');
    expect(cardVerdict('read', card(), read())).toBe('keep');
    expect(cardVerdict('read', card({}, 'account'), read({ values: ['b'] }))).toBe('retire');
    expect(cardVerdict('read', card(), read({ values: ['b'] }))).toBe('keep');
  });

  test('retires on a changed or ambiguous target and keeps on a busy desktop', () => {
    expect(cardVerdict('read', card(), 'target_changed')).toBe('retire');
    expect(cardVerdict('read', card(), 'target_unverified')).toBe('retire');
    expect(cardVerdict('read', card(), 'desktop_queued')).toBe('keep');
  });

  test('leaves a send card to the comparison its read already made', () => {
    expect(cardVerdict('read', card({}, 'send'), read({ section: ['Wed'] }))).toBe('keep');
    expect(cardVerdict('read', card({}, 'send'), 'context_changed')).toBe('retire');
  });
});

describe('checkActionCard', () => {
  const store = (current: NeoQuestion | null) => ({
    inTransaction: <T>(fn: () => T) => fn(),
    getQuestion: vi.fn(() => current),
    retireActionCard: vi.fn((question: NeoQuestion) => question),
  });

  test('closes an expired card instead of copying it', async () => {
    const open = store(card({ heldAt: 5 }));
    const readScope = vi.fn();
    expect(
      await checkActionCard(card(), 1000 + ACTION_CARD_LIFETIME_MS, open as never, readScope)
    ).toBe('retire');
    expect(open.retireActionCard).toHaveBeenCalledTimes(1);
    expect(readScope).not.toHaveBeenCalled();
  });

  test('a page change read just before the limit is not reported as expiry', async () => {
    const open = store(card());
    const now = 1000 + ACTION_CARD_LIFETIME_MS - 1;
    vi.mocked(readWorkerActionSnapshot).mockResolvedValueOnce('target_changed');
    expect(await checkActionCard(card(), now, open as never, vi.fn())).toBe('retire');
    expect(open.retireActionCard).toHaveBeenCalledWith(card(), now);
  });

  test('keeps the card when its todo is no longer active for a read', async () => {
    const open = store(card());
    const readScope = vi.fn(async () => ({
      todo: undefined,
      workDir: null,
      liveTodos: [],
      dataDir: '/nonexistent',
      humanPays: false,
      recordAudit: async () => {},
      recordPaymentSeen: async () => {},
    }));
    expect(await checkActionCard(card(), 2000, open as never, readScope)).toBe('keep');
    expect(readScope).toHaveBeenCalledTimes(1);
    expect(open.retireActionCard).not.toHaveBeenCalled();
  });
});
