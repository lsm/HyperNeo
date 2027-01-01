import type {
  NeoPaymentFacts,
  NeoQuestion,
  NeoQuestionAction,
} from '@hyperneo/shared/types/neo-ask';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createNeoWorkerQuestionWriter } from '../../../../src/lib/neo/question-operations.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const host = vi.hoisted(() => ({
  calls: [] as { tool: string; paymentFacts?: unknown; cardCompare?: string }[],
  timer: '',
  recipient: '',
  facts: undefined as unknown,
  features: [] as string[],
}));
vi.mock('../../../../src/lib/desktop/call-audit.ts', () => ({
  dispatchAuditedDesktopCall: async (
    _dir: string,
    request: { tool: string; arguments: { locate?: unknown } }
  ) => {
    host.calls.push(request);
    return {
      decision: 'allowed',
      reason: null,
      dispatched: true,
      bundle_id: app,
      structuredContent:
        request.tool === 'get_window_state'
          ? {
              ...page,
              observations: [
                ...page.observations,
                { role: 'AXStaticText', label: host.timer, depth: 1, walk_order: 9 },
                {
                  role: 'AXTextField',
                  title: 'Recipient',
                  value: host.recipient,
                  depth: 1,
                  walk_order: 10,
                },
              ],
              ...(request.arguments.locate !== undefined && { payment_facts: host.facts }),
            }
          : { effect: 'confirmed' },
    };
  },
}));
vi.mock('../../../../src/lib/desktop/app-build.ts', () => ({
  readDesktopAppBuild: async () => ({ version: '1', commit: null, features: host.features }),
}));

const {
  checkPaymentFacts,
  paymentMethod,
  prepareWorkerAction,
  readWorkerActionSnapshot,
  WorkerActionSchema,
} = await import('../../../../src/lib/desktop/worker-action.ts');
const { checkActionCard } = await import('../../../../src/lib/neo/action-card-check.ts');

const app = 'com.google.Chrome';
const page = {
  pid: 42,
  window_id: 7,
  window_title: 'Checkout',
  window_bounds: { x: 0, y: 0 },
  screenshot_scale: 2,
  ui_tree_revision: 6,
  located: 1,
  elements: [
    {
      role: 'AXButton',
      label: 'Pay',
      depth: 2,
      walk_order: 1,
      element_token: 's00000006:1',
      web_origin: 'https://shop.example',
      frame: { x: 10, y: 50, w: 80, h: 20 },
    },
  ],
  observations: [{ role: 'AXStaticText', label: 'Amount due $42.00', depth: 2, walk_order: 0 }],
};
const facts: NeoPaymentFacts = {
  address: 'https://shop.example/pay?invoice=7',
  button: ['AXButton', 'pay'],
  amount: ['42.00', '$'],
  numbers: ['inv-7'],
  payee: ['acme store'],
  method: ['visa ending in 4242'],
  choices: [['visa ending in 4242', 1]],
};
const stated = { amount: '42.00', currency: 'USD', method: '4242', payee: 'Acme Store' };
const call = {
  tool: 'click',
  args: { pid: 42, window_id: 7, element_token: 's00000006:1', ui_tree_revision: 6 },
};
const scope = {
  todo: {
    id: 'todo',
    worker: 'worker',
    title: 'Pay',
    named: null,
    apps: JSON.stringify([{ bundleId: app }]),
    askApps: JSON.stringify([{ bundleId: app, seen: 'all' }]),
    active: 1,
  },
  workDir: '/work',
  liveTodos: ['todo'],
  dataDir: '/data',
  humanPays: false,
  recordAudit: async () => {},
};
const action = (payment?: typeof stated) =>
  ({ kind: 'payment', app, summary: 'Pay the invoice', call, payment }) as NeoQuestionAction;

beforeEach(() => {
  host.calls = [];
  host.facts = facts;
  host.timer = '';
  host.features = ['paymentFacts', 'paymentRead'];
  host.recipient = 'Alice';
});

describe('checkPaymentFacts', () => {
  test('accepts what the page shows', () => {
    expect(checkPaymentFacts(stated, facts)).toEqual({ value: facts });
    const euro = { ...facts, amount: ['1.234,50', '€'] as [string, string], payee: [] };
    expect(
      checkPaymentFacts(
        { ...stated, amount: '1234.50', currency: 'eur', payee: 'shop.example' },
        euro
      )
    ).toEqual({ value: euro });
    expect(
      checkPaymentFacts({ ...stated, method: 'Mastercard' }, { ...facts, method: [] })
    ).toHaveProperty('value');
  });

  test.each([
    ['usd', '$'],
    ['$', 'USD'],
    ['eur', '€'],
    ['€', 'EUR'],
  ])('matches the page currency %s with the stated %s', (unit, currency) => {
    const shown = { ...facts, amount: ['42.00', unit] as [string, string] };
    expect(checkPaymentFacts({ ...stated, currency }, shown)).toEqual({ value: shown });
  });

  test.each([
    [
      'no single amount due',
      stated,
      { ...facts, amount: null },
      'the page shows no single amount due',
    ],
    ['another amount', { ...stated, amount: '24.00' }, facts, 'the page shows 42.00 $'],
    ['another currency', { ...stated, currency: 'EUR' }, facts, 'the currency $'],
    ['another method', { ...stated, method: '1111' }, facts, 'the method visa ending in 4242'],
    ['another payee', { ...stated, payee: 'Other' }, facts, 'the payee shop.example, acme store'],
  ] as const)('refuses %s', (_, given, shown, reason) => {
    const checked = checkPaymentFacts(given, shown);
    expect(checked).toHaveProperty('reason');
    expect('reason' in checked && checked.reason).toContain(reason);
  });

  test('a stated payment belongs only to a payment card', () => {
    expect(WorkerActionSchema.safeParse(action(stated)).success).toBe(true);
    expect(WorkerActionSchema.safeParse({ ...action(stated), kind: 'account' }).success).toBe(
      false
    );
  });
});

describe('readWorkerActionSnapshot', () => {
  test('keeps the payment facts the host read on the card', async () => {
    const read = await readWorkerActionSnapshot(action(stated), scope);
    expect(typeof read !== 'string' && 'token' in read && read.snapshot.payment).toEqual(facts);
  });

  test('refuses a payment card the page does not show', async () => {
    host.facts = { ...facts, amount: null };
    expect(await readWorkerActionSnapshot(action(stated), scope)).toMatch(/^payment_not_verified/);
  });

  test('keeps the other facts when the page shows no single amount', async () => {
    const shown = { ...facts, amount: null };
    host.facts = shown;
    const read = await readWorkerActionSnapshot(action(), scope);
    if (typeof read === 'string' || !('token' in read)) throw new Error(String(read));
    expect(read.snapshot.payment).toEqual(shown);
    host.facts = { ...shown, payee: ['other store'] };
    const open = { ...action(), snapshot: read.snapshot };
    expect(await readWorkerActionSnapshot(open, scope, read.snapshot)).toBe('context_changed');
  });

  test('asks with the summary alone when the page facts cannot be read', async () => {
    host.facts = undefined;
    const read = await readWorkerActionSnapshot(action(), scope);
    expect(typeof read !== 'string' && 'token' in read && read.snapshot.target).toBeTruthy();
    expect(typeof read !== 'string' && 'token' in read && read.snapshot).not.toHaveProperty(
      'payment'
    );
  });

  test('keeps the amount the page shows when the payment method is unclear', async () => {
    const unclear = { ...facts, choices: [['visa ending in 4242', 0]] };
    host.facts = unclear;
    const read = await readWorkerActionSnapshot(action(), scope);
    expect(typeof read !== 'string' && 'token' in read && read.snapshot.payment).toEqual(unclear);
    expect(await readWorkerActionSnapshot(action(stated), scope)).toMatch(/^payment_not_verified/);
  });

  test('leaves the card as it is with a host that only checks the facts', async () => {
    host.features = ['paymentFacts'];
    host.facts = undefined;
    const read = await readWorkerActionSnapshot(action(), scope);
    expect(typeof read !== 'string' && 'token' in read && read.snapshot).not.toHaveProperty(
      'payment'
    );
  });
});

describe('paymentMethod', () => {
  const visa = 'visa ending in 4242';
  const master = 'mastercard ending in 1111';
  test.each([
    [
      'the selected radio button',
      [visa, master],
      [
        [visa, '0'],
        [master, '1'],
      ],
      { value: master },
    ],
    ['a text that repeats its state', [`${visa} 1`], [[visa, '1']], { value: visa }],
    ['the menu value', [`pay with ${visa}`], [['pay with', visa]], { value: visa }],
    ['a method without a choice', [visa], [['add insurance', '1']], { value: visa }],
    ['nothing for several named cards', [visa, master], [], { value: undefined }],
  ])('names %s', (_, method, choices, shown) => {
    expect(paymentMethod({ ...facts, method, choices: choices as never })).toEqual(shown);
  });

  test.each([
    ['none is selected', ['0', '0']],
    ['two are selected', ['1', '1']],
    ['the state cannot be read', [null, null]],
  ])('refuses the card when %s', (_, [first, second]) => {
    const shown = {
      ...facts,
      method: [visa, master],
      choices: [
        [visa, first],
        [master, second],
      ] as NeoPaymentFacts['choices'],
    };
    const checked = checkPaymentFacts(stated, shown);
    expect('reason' in checked && checked.reason).toContain('one selected payment method');
  });

  test('refuses a stated method that is offered but not selected', () => {
    const shown = {
      ...facts,
      method: [visa, master],
      choices: [
        [visa, '0'],
        [master, '1'],
      ] as NeoPaymentFacts['choices'],
    };
    expect(checkPaymentFacts(stated, shown)).toHaveProperty('reason');
    expect(checkPaymentFacts({ ...stated, method: '1111' }, shown)).toHaveProperty('value');
  });
});

describe('an open payment card', () => {
  test('detects a changed field when comparing snapshots', async () => {
    const read = await readWorkerActionSnapshot(action(stated), scope);
    if (typeof read === 'string' || !('token' in read)) throw new Error(String(read));
    const open = { ...action(stated), snapshot: read.snapshot };
    host.recipient = 'Bob';
    expect(await readWorkerActionSnapshot(open, scope, read.snapshot)).toBe('context_changed');
  });

  test.each([
    ['the amount due changes', { ...facts, amount: ['45.00', '$'] }, true],
    ['another saved card is chosen', { ...facts, choices: [['visa ending in 4242', 0]] }, true],
    ['the address cannot be read for a moment', { ...facts, address: null }, false],
    ['the button is no longer located', undefined, false],
  ])('is compared with the page when %s', async (_, shown, changed) => {
    const read = await readWorkerActionSnapshot(action(stated), scope);
    if (typeof read === 'string' || !('token' in read)) throw new Error(String(read));
    const open = { ...action(stated), snapshot: read.snapshot };
    host.facts = shown;
    const fresh = await readWorkerActionSnapshot(open, scope, read.snapshot);
    expect(fresh === 'context_changed').toBe(changed);
  });
});

describe('prepareWorkerAction', () => {
  test('sends the approved facts with the input', async () => {
    const read = await readWorkerActionSnapshot(action(stated), scope);
    if (typeof read === 'string' || !('token' in read)) throw new Error(String(read));
    const prepared = await prepareWorkerAction(
      { ...action(stated), snapshot: read.snapshot },
      'card',
      Date.now() + 600000,
      async () => scope
    );
    await prepared.perform?.();
    expect(host.calls.find((request) => request.tool === 'click')).toMatchObject({
      paymentFacts: facts,
      cardCompare: 'values',
    });
  });

  test('keeps the card when other text on the page changes', async () => {
    const read = await readWorkerActionSnapshot(action(stated), scope);
    if (typeof read === 'string' || !('token' in read)) throw new Error(String(read));
    const approved = { ...action(stated), snapshot: read.snapshot };
    host.timer = 'Offer ends in 09:58';
    expect(typeof (await readWorkerActionSnapshot(approved, scope, read.snapshot))).toBe('object');
    const prepared = await prepareWorkerAction(
      approved,
      'card',
      Date.now() + 600000,
      async () => scope
    );
    expect(prepared).toHaveProperty('perform');
    const older = { ...approved, snapshot: { ...read.snapshot, payment: undefined } };
    expect(await readWorkerActionSnapshot(older, scope, older.snapshot)).toBe('context_changed');
  });
});

describe('checkActionCard', () => {
  test('keeps the payment question across page changes and the click deadline', async () => {
    host.facts = undefined;
    const read = await readWorkerActionSnapshot(action(), scope);
    if (typeof read === 'string' || !('token' in read)) throw new Error(String(read));
    const open = { ...action(), snapshot: read.snapshot };
    const now = Date.now();
    const card = {
      id: 'card',
      state: 'open',
      todoId: 'todo',
      sourceSession: { adapter: 'hyperneo', id: 'worker' },
      createdAt: now,
      action: open,
    } as unknown as NeoQuestion;
    const store = {
      inTransaction: (run: () => unknown) => run(),
      getQuestion: () => card,
      retireActionCard: () => card,
    } as unknown as Parameters<typeof checkActionCard>[2];
    host.timer = 'Offer ends in 09:58';
    expect(await checkActionCard(card, now, store, async () => scope)).toBe('keep');
    const prepared = await prepareWorkerAction(open, 'card', now + 600000, async () => scope);
    expect(prepared).toHaveProperty('perform');
    host.recipient = 'Bob';
    expect(await checkActionCard(card, now, store, async () => scope)).toBe('keep');
    expect(await checkActionCard(card, now + 600000, store, async () => scope)).toBe('keep');
  });
});

describe('createNeoWorkerQuestionWriter', () => {
  test('shows the site, amount, payee and method on the payment card', async () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    store.openMatter({
      id: 'ask',
      sessionId: 'neo',
      projectId: null,
      originMessageId: null,
      title: 'Pay',
      request: 'Pay',
      createdAt: 1,
    });
    const todo = store.addTodo(
      'todo',
      'ask',
      { title: 'Pay', doneWhen: 'Done', check: null, instruction: null, named: null },
      1
    );
    const ref = { adapter: 'hyperneo', id: 'worker' };
    sessions.bind(todo.id, ref, 2);
    store.updateTodo(todo, { state: 'doing', startedAt: 2 }, 2);
    const read = await readWorkerActionSnapshot(action(stated), scope);
    if (typeof read === 'string' || !('token' in read)) throw new Error(String(read));
    const write = createNeoWorkerQuestionWriter(
      store,
      sessions,
      () => 'en',
      async (source) => ({ ...source, name: 'W', label: 'W', provider: 'Test', link: null }),
      undefined,
      undefined,
      false,
      undefined,
      { ...read.snapshot, payment: { ...facts, method: [] } }
    );
    const written = await write(ref, {
      todoId: 'todo',
      kind: 'question',
      title: 'Approve payment',
      options: ['Approve', 'Decline'],
      language: 'en',
      report: 'Pay it',
      action: action(stated),
    });
    expect(written).toMatchObject({ ok: true });
    expect(store.listQuestions('ask')[0].text).toBe(
      [
        `Payment · ${app}`,
        'https://shop.example',
        'Amount: 42.00 $',
        'Payee: shop.example · acme store',
        'Method: not shown on the page',
        'Pay the invoice',
      ].join('\n')
    );
  });
});

describe('an unclear card', () => {
  const unclear = { ...action(), kind: 'unclear', summary: 'Book the table' } as NeoQuestionAction;

  test('keeps what the page shows and sends it with the approved input and its kind', async () => {
    const read = await readWorkerActionSnapshot(unclear, scope);
    if (typeof read === 'string' || !('token' in read)) throw new Error(String(read));
    expect(read.snapshot.payment).toEqual(facts);
    const prepared = await prepareWorkerAction(
      { ...unclear, snapshot: read.snapshot },
      'card',
      Date.now() + 600000,
      async () => scope
    );
    await prepared.perform?.();
    expect(host.calls.find((request) => request.tool === 'click')).toMatchObject({
      cardKind: 'unclear',
      paymentFacts: facts,
    });
  });

  test.each(['payment', 'unclear'] as const)(
    'a %s card is refused before any window read when the human pays',
    async (kind) => {
      host.calls.length = 0;
      const request = { ...unclear, kind, ...(kind === 'payment' && { payment: stated }) };
      expect(await readWorkerActionSnapshot(request, { ...scope, humanPays: true })).toBe(
        'payment_left_to_human: the human presses this button'
      );
      expect(host.calls).toEqual([]);
    }
  );

  test('is refused when the window read has no page facts', async () => {
    host.facts = undefined;
    expect(await readWorkerActionSnapshot(unclear, scope)).toBe(
      'context_incomplete: the window read shows no page facts'
    );
  });

  test('warns that the button may place the order and charge a saved method', async () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    store.openMatter({
      id: 'ask',
      sessionId: 'neo',
      projectId: null,
      originMessageId: null,
      title: 'Book',
      request: 'Book',
      createdAt: 1,
    });
    const todo = store.addTodo(
      'todo',
      'ask',
      { title: 'Book', doneWhen: 'Done', check: null, instruction: null, named: null },
      1
    );
    const ref = { adapter: 'hyperneo', id: 'worker' };
    sessions.bind(todo.id, ref, 2);
    store.updateTodo(todo, { state: 'doing', startedAt: 2 }, 2);
    const read = await readWorkerActionSnapshot(unclear, scope);
    if (typeof read === 'string' || !('token' in read)) throw new Error(String(read));
    const write = createNeoWorkerQuestionWriter(
      store,
      sessions,
      () => 'en',
      async (source) => ({ ...source, name: 'W', label: 'W', provider: 'Test', link: null }),
      undefined,
      undefined,
      false,
      undefined,
      read.snapshot
    );
    const written = await write(ref, {
      todoId: 'todo',
      kind: 'question',
      title: 'Approve the button',
      options: ['Approve', 'Decline'],
      language: 'en',
      report: 'Book it',
      action: unclear,
    });
    expect(written).toMatchObject({ ok: true });
    expect(store.listQuestions('ask')[0].text).toBe(
      [
        `Unclear button · ${app}`,
        'https://shop.example',
        'Amount: 42.00 $',
        'Payee: shop.example · acme store',
        'Method: visa ending in 4242',
        'Pressing “Pay” on Checkout · https://shop.example may place the order and charge a saved payment method.',
        'Book the table',
      ].join('\n')
    );
  });
});
