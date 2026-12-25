import type { NeoQuestion, NeoQuestionAction } from '@hyperneo/shared/types/neo-ask';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const host = vi.hoisted(() => ({
  calls: [] as { tool: string; cardCompare?: string }[],
  window: {} as unknown,
  features: [] as string[],
}));
vi.mock('../../../../src/lib/desktop/call-audit.ts', () => ({
  dispatchAuditedDesktopCall: async (
    _dir: string,
    request: { tool: string; cardCompare?: string }
  ) => {
    host.calls.push(request);
    return {
      decision: 'allowed',
      reason: null,
      dispatched: true,
      bundle_id: app,
      structuredContent:
        request.tool === 'get_window_state' ? host.window : { effect: 'confirmed' },
    };
  },
}));
vi.mock('../../../../src/lib/desktop/app-build.ts', () => ({
  readDesktopAppBuild: async () => ({ version: '1', commit: null, features: host.features }),
}));

const { approvalSnapshot } = await import('../../../../src/lib/desktop/approval-snapshot.ts');
const { prepareWorkerAction } = await import('../../../../src/lib/desktop/worker-action.ts');
const { checkActionCard } = await import('../../../../src/lib/neo/action-card-check.ts');

const app = 'com.google.Chrome';
const origin = 'https://clinic.example';
const frame = { w: 80, h: 20 };
const page = ({ timer = 'Ends in 09:59', when = 'Tue 10:00', email = 'ada@example.com' } = {}) => ({
  pid: 42,
  window_id: 7,
  window_title: 'Booking',
  window_bounds: { x: 0, y: 0 },
  screenshot_scale: 2,
  ui_tree_revision: 6,
  located: 3,
  elements: [
    {
      role: 'AXTextField',
      title: 'Email',
      value: email,
      depth: 2,
      walk_order: 1,
      element_token: 's6:1',
      web_origin: origin,
      frame: { ...frame, x: 10, y: 10 },
    },
    {
      role: 'AXButton',
      label: 'Confirm',
      depth: 2,
      walk_order: 3,
      element_token: 's6:3',
      web_origin: origin,
      frame: { ...frame, x: 10, y: 50 },
    },
  ],
  observations: [
    { role: 'AXStaticText', label: timer, depth: 1, walk_order: 0 },
    { role: 'AXStaticText', label: when, depth: 2, walk_order: 2 },
  ],
});
const call = {
  tool: 'click',
  args: { pid: 42, window_id: 7, element_token: 's6:3', ui_tree_revision: 6 },
};
const plan = {
  site: origin,
  steps: [{ tool: 'click', label: 'Confirm', page: 'Booking', leadsTo: 'Booked' }],
};
const todo = {
  id: 'todo',
  worker: 'worker',
  title: 'Book',
  named: null,
  apps: JSON.stringify([{ bundleId: app }]),
  askApps: JSON.stringify([{ bundleId: app, seen: 'all' }]),
  active: 1,
};
const scope = {
  todo,
  workDir: '/work',
  liveTodos: ['todo'],
  dataDir: '/data',
  humanPays: false,
  recordAudit: async () => {},
};

async function approve(kind: NeoQuestionAction['kind'], change: Parameters<typeof page>[0]) {
  const snapshot = approvalSnapshot(page(), call)?.value?.snapshot;
  const action = {
    kind,
    app,
    summary: 'Book Tuesday',
    call,
    snapshot,
    ...(kind === 'step' && { plan }),
  } as NeoQuestionAction;
  host.window = page(change);
  const prepared = await prepareWorkerAction(
    action,
    'card',
    Date.now() + 600000,
    async () => scope
  );
  if (!prepared.perform) return prepared.refused;
  await prepared.perform();
  return host.calls.find((request) => request.tool === 'click');
}

beforeEach(() => {
  host.calls = [];
  host.features = ['approvedCardView'];
});

describe('prepareWorkerAction', () => {
  test('sends a step input when only a timer or a field value changed', async () => {
    const click = await approve('step', { timer: 'Ends in 08:12', email: 'b@example.com' });
    expect(click).toMatchObject({ tool: 'click', cardCompare: 'view' });
  });

  test.each(['account', 'delete'] as const)(
    'asks the host to compare values for %s',
    async (kind) => {
      const click = await approve(kind, { timer: 'Ends in 08:12' });
      expect(click).toMatchObject({ tool: 'click', cardCompare: 'values' });
    }
  );

  test('leaves the comparison to an older host that does not list it', async () => {
    host.features = [];
    const click = await approve('step', { timer: 'Ends in 08:12' });
    expect(click).toMatchObject({ tool: 'click' });
    expect(click).not.toHaveProperty('cardCompare');
  });

  test.each([
    ['step', { when: 'Wed 09:00' }],
    ['account', { email: 'b@example.com' }],
    ['delete', { email: 'b@example.com' }],
    ['send', { timer: 'Ends in 08:12' }],
  ] as const)('sends no %s input when %o changed', async (kind, change) => {
    expect(await approve(kind, change)).toBe('context_changed');
    expect(host.calls.some((request) => request.tool === 'click')).toBe(false);
  });
});

const vehicles = (second = 0, plates = ['ABC 1001', 'ABC 1002', 'ABC 1003']) => ({
  ...page(),
  ui_tree_revision: 6 + second,
  located: 3,
  elements: plates.map((_plate, index) => ({
    role: 'AXButton',
    label: 'DELETE',
    depth: 3,
    walk_order: index * 3 + 3,
    element_token: `s${6 + second}:${index * 3 + 3}`,
    web_origin: origin,
    web_path: '/vehicles',
    frame: { ...frame, x: 10, y: 50 + index * 30 },
  })),
  observations: [
    { role: 'AXStaticText', value: `Session ends in ${600 - second}`, depth: 1, walk_order: 0 },
    ...plates.flatMap((plate, index) => [
      { role: 'AXRow', depth: 2, walk_order: index * 3 + 1 },
      { role: 'AXStaticText', value: plate, depth: 3, walk_order: index * 3 + 2 },
    ]),
  ],
});

describe('an approval on a page that changes every second', () => {
  const action = {
    kind: 'delete',
    app,
    summary: 'Remove one vehicle',
    call,
    snapshot: approvalSnapshot(vehicles(), call).value?.snapshot,
  } as NeoQuestionAction;
  const open = {
    id: 'card',
    askId: 'ask',
    state: 'open',
    createdAt: 1000,
    todoId: 'todo',
    sourceSession: { adapter: 'hyperneo', id: 'worker' },
    action,
  } as NeoQuestion;
  const store = () => ({
    inTransaction: <T>(fn: () => T) => fn(),
    getQuestion: () => open,
    retireActionCard: vi.fn((question: NeoQuestion) => question),
  });
  const sweep = (cards: ReturnType<typeof store>) =>
    checkActionCard(open, 2000, cards as never, async () => scope);

  test('checkActionCard keeps the card and prepareWorkerAction sends its click', async () => {
    const cards = store();
    for (let second = 1; second <= 5; second++) {
      host.window = vehicles(second);
      expect(await sweep(cards)).toBe('keep');
    }
    expect(cards.retireActionCard).not.toHaveBeenCalled();
    host.window = vehicles(6);
    const approved = await prepareWorkerAction(
      action,
      'card',
      Date.now() + 600000,
      async () => scope
    );
    expect(await approved.perform?.()).toMatchObject({ dispatched: true });
    expect(host.calls.find((request) => request.tool === 'click')).toMatchObject({
      arguments: { element_token: 's12:3', ui_tree_revision: 12 },
      cardCompare: 'values',
    });
  });

  test('checkActionCard retires the card when its row is gone', async () => {
    const cards = store();
    host.window = vehicles(1, ['ABC 1002', 'ABC 1003']);
    expect(await sweep(cards)).toBe('retire');
    expect(cards.retireActionCard).toHaveBeenCalledTimes(1);
  });
});
