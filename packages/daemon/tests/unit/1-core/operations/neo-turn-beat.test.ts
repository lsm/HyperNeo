import { createNeoStepSweep } from '../../helpers/neo-service.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createNeoAttentionRound } from '../../../../src/lib/neo/attention/round.ts';
import { NEO_ATTENTION_KINDS } from '../../../../src/lib/neo/attention/decide.ts';
import {
  createNeoAttention,
  neoAttentionDelivery,
} from '../../../../src/lib/neo/attention/tell.ts';
import { neoTurnEffects, planNeoStuckCards } from '../../../../src/lib/neo/attention/turn-beat.ts';
import type { NeoStatusLine } from '../../../../src/lib/neo/status-codes.ts';
import { createMailboxEntry } from '../../../../src/lib/mailbox/entry.ts';
import { heldNeoNotes } from '../../../../src/storage/repositories/neo-attention-round-read.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoWakeQueueRepository } from '../../../../src/storage/repositories/neo-wake-queue-repository.ts';
import {
  NeoAskTodoRepository,
  type NeoTodoDraft,
} from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const T0 = 1_000_000;
const ROOT = 'neo:root';
const draft: NeoTodoDraft = {
  title: 'Ship it',
  doneWhen: 'Shipped',
  check: null,
  named: null,
  instruction: null,
  approvedAt: T0,
  dependsOn: [],
};

describe('the Neo attention round and one-day card', () => {
  let db: Database;
  let store: NeoAskTodoRepository;
  let sessions: NeoTodoSessionRepository;
  let sweep: ReturnType<typeof createNeoStepSweep>;
  let posts: ({ id: string; cardId: string } & NeoStatusLine)[];

  const lists = () =>
    (
      db.prepare("SELECT payload FROM job_queue WHERE queue = 'mailbox'").all() as {
        payload: string;
      }[]
    )
      .map((row) => String(JSON.parse(row.payload).message.message.content))
      .filter((text) => text.startsWith('# Neo attention round'));
  const cards = () =>
    store.listQuestions('ask-1').map(({ text, todos, state }) => ({ text, todos, state }));
  const add = (id: string, title = 'Ship it', at = T0) =>
    store.addTodo(id, 'ask-1', { ...draft, title, approvedAt: at }, at);

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    store = new NeoAskTodoRepository(db);
    store.openMatter({
      id: 'ask-1',
      title: 'Cache layer',
      request: 'Build the cache layer',
      sessionId: ROOT,
      projectId: null,
      originMessageId: null,
      createdAt: T0,
    });
    sessions = new NeoTodoSessionRepository(db);
    posts = [];
    sweep = createNeoStepSweep(
      db,
      store,
      ROOT,
      {
        sessions,
        packs: () => [],
        limits: () => ({ running: 6, perGroup: 3 }),
        scan: async () => [],
        tell: createNeoAttention({
          kinds: () => NEO_ATTENTION_KINDS,
          read: () => ({ covered: false, latestReportAt: null }),
          ...neoAttentionDelivery(db, () => ROOT),
          dropped: () => {},
        }),
        failed: (_event, error) => {
          throw error;
        },
      },
      {
        posted: (id) => posts.some((post) => post.id === id),
        post: async (id, cardId, line) => posts.push({ id, cardId, ...line }) > 0,
      }
    );
  });
  afterEach(() => db.close());

  const woken = async (at: number) => {
    await sweep(at + 10 * MINUTE);
    await sweep(at + 50 * MINUTE);
  };
  const fail = (id: string, at: number) =>
    store.updateTodo(store.getTodo(id)!, { state: 'blocked', blockedBy: 'failure' }, at);

  test('a chore that turns ten minutes old goes to the helper by itself, without a sweep', async () => {
    add('todo-1', 'Ship it', Date.now());
    const started = Promise.withResolvers<string>();
    const run = gatewayFor(db).run.bind(gatewayFor(db));
    const heldAt = Date.now() - 10 * MINUTE + 200;
    const entry = createMailboxEntry({
      to: { kind: 'session', sessionId: ROOT },
      origin: 'neo.attention',
      messageUuid: 'done-report',
      message: {
        type: 'user',
        parent_tool_use_id: null,
        message: { role: 'user', content: 'The worker finished' },
      },
    });
    const attention = {
      kind: 'worker.report',
      subject: { type: 'todo', id: 'todo-1' },
      since: heldAt,
      level: 2 as const,
      latestOnly: false,
    };
    new NeoWakeQueueRepository(db).holdOnce(entry, 'worker.report:todo-1', attention);
    expect(await run(heldNeoNotes, { sessionId: ROOT, legacyOnly: true })).toEqual([]);
    expect(await run(heldNeoNotes, { sessionId: ROOT, legacyOnly: false })).toMatchObject([
      { covered: false, matterId: 'ask-1', text: 'The worker finished' },
    ]);
    const round = createNeoAttentionRound({
      sessions,
      packs: () => [],
      limits: () => ({ running: 6, perGroup: 3 }),
      turns: neoTurnEffects(store, run, { posted: () => false, post: async () => true }, sessions),
      messages: async () => [],
      session: () => ROOT,
      busy: () => true,
      held: async () =>
        (await run(heldNeoNotes, { sessionId: ROOT, legacyOnly: false })).map((row) => ({
          ...row,
          heldAt,
          chore: true,
        })),
      now: () => Date.now(),
      named: () => {},
      goalRounds: { running: () => false, start: async () => {} },
      clone: {
        state: () => ({ running: false, held: new Set(), free: () => true }),
        start: async ({ text }) => started.resolve(text),
      },
      runDbOp: run,
      failed: (error) => started.reject(error),
    });
    let early = true;
    void started.promise.then(() => {
      expect(early).toBe(false);
    });
    await round.trigger('chore');
    early = false;
    expect(await started.promise).toContain('The worker finished');
    expect(lists()).toEqual([]);
    await round.dispose();
  });

  test('a round whose session lookup fails is retried instead of dropped', async () => {
    const run = gatewayFor(db).run.bind(gatewayFor(db));
    const failures: unknown[] = [];
    const looked = Promise.withResolvers<void>();
    let lookups = 0;
    const round = createNeoAttentionRound({
      sessions,
      packs: () => [],
      limits: () => ({ running: 6, perGroup: 3 }),
      turns: neoTurnEffects(store, run, { posted: () => false, post: async () => true }, sessions),
      messages: async () => [],
      session: async () => {
        lookups++;
        if (lookups === 1) throw new Error('read queue full');
        looked.resolve();
        return ROOT;
      },
      busy: () => true,
      held: async () => [],
      now: () => T0,
      named: () => {},
      goalRounds: { running: () => false, start: async () => {} },
      clone: {
        state: () => ({ running: false, held: new Set(), free: () => true }),
        start: async () => {},
      },
      runDbOp: run,
      failed: (error) => failures.push(error),
      sessionRetryMs: 10,
    });
    await round.trigger('sweep');
    await looked.promise;
    await round.dispose();
    expect(failures).toHaveLength(1);
    expect(lookups).toBe(2);
  });

  test('a sweep arriving during a round keeps the pending settled trigger', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const run = gatewayFor(db).run.bind(gatewayFor(db));
    let reading = false;
    const round = createNeoAttentionRound({
      sessions,
      packs: () => [],
      limits: () => ({ running: 6, perGroup: 3 }),
      turns: neoTurnEffects(store, run, { posted: () => false, post: async () => true }, sessions),
      messages: async () => {
        if (!reading) {
          reading = true;
          entered.resolve();
          await release.promise;
        }
        return [];
      },
      session: () => ROOT,
      busy: () => true,
      held: async () => [],
      now: () => T0 + 10 * MINUTE,
      named: () => {},
      goalRounds: { running: () => false, start: async () => {} },
      clone: {
        state: () => ({ running: false, held: new Set(), free: () => true }),
        start: async () => {},
      },
      runDbOp: run,
      failed: (error) => {
        throw error;
      },
    });
    const first = round.trigger('sweep');
    await entered.promise;
    add('todo-1');
    const settled = round.trigger('settled');
    const sweepAgain = round.trigger('sweep');
    release.resolve();
    await Promise.all([first, settled, sweepAgain]);
    const queued = db
      .prepare(
        "SELECT json_extract(payload, '$.message.message.content') AS text FROM job_queue WHERE queue = 'mailbox'"
      )
      .all();
    expect(queued).toEqual([{ text: expect.stringContaining('(todo-1): it has no instruction') }]);
  });

  test('a step that fails wakes Neo at ten minutes, and its second reminder goes to the helper', async () => {
    add('todo-1');
    fail('todo-1', T0);
    await sweep(T0 + 10 * MINUTE);
    expect(lists()).toHaveLength(1);
    for (let at = T0 + 50 * MINUTE; at <= T0 + 130 * MINUTE; at += 40 * MINUTE) {
      await sweep(at + MINUTE);
    }
    expect(lists()).toHaveLength(3);
    expect(sweep.helped).toEqual([expect.stringContaining('(todo-1)')]);
  });

  test('a step joining the list wakes Neo even when the list was told minutes ago', async () => {
    add('todo-1', 'First');
    await sweep(T0 + 10 * MINUTE);
    add('todo-2', 'Second', T0 + 15 * MINUTE);
    await sweep(T0 + 25 * MINUTE);
    expect(lists()).toHaveLength(2);
    expect(lists()[1]).toContain('(todo-2)');
    await sweep(T0 + 26 * MINUTE);
    expect(lists()).toHaveLength(2);
  });

  test('the one-day card waits until Neo was woken twice for the step', async () => {
    add('todo-1');
    await sweep(T0 + DAY);
    await sweep(T0 + DAY + MINUTE);
    expect(cards()).toEqual([]);
    await sweep(T0 + DAY + 40 * MINUTE);
    expect(cards()).toEqual([]);
    await sweep(T0 + DAY + 41 * MINUTE);
    expect(cards()).toHaveLength(1);
  });

  test('five steps waiting on Neo are one list message, and their second reminder goes to the helper', async () => {
    for (let index = 0; index < 5; index++) add(`todo-${index}`, `Step ${index}`);
    await sweep(T0 + 10 * MINUTE);
    expect(lists()).toHaveLength(1);
    expect(
      lists()[0]
        .split('\n')
        .filter((line) => line.startsWith('- Todo '))
    ).toHaveLength(5);
    expect(lists()[0]).toContain('- Todo "Step 0" (todo-0): it has no instruction');
    await sweep(T0 + 50 * MINUTE);
    expect(lists()).toHaveLength(1);
    expect(sweep.helped).toHaveLength(1);
    expect(sweep.helped[0].match(/^- Todo /gm)).toHaveLength(5);
  });

  test('a step that has been stuck for a day goes to Neo first when Neo is idle', async () => {
    add('todo-1');
    await sweep(T0 + DAY);
    expect(lists()).toHaveLength(1);
    expect(sweep.helped).toEqual([]);
  });

  test('a step goes to the helper once it has waited ten minutes for a busy Neo', async () => {
    add('todo-1');
    sweep.neo.busy = true;
    await sweep(T0);
    await sweep(T0 + 5 * MINUTE);
    expect(sweep.helped).toEqual([]);
    await sweep(T0 + 10 * MINUTE);
    expect(sweep.helped).toHaveLength(1);
    expect(lists()).toEqual([]);
  });

  test('six steps wait ten minutes for the helper, and Neo is not woken', async () => {
    for (let index = 0; index < 6; index++) add(`todo-${index}`, `Step ${index}`);
    await sweep(T0);
    expect(sweep.helped).toEqual([]);
    await sweep(T0 + 10 * MINUTE);
    expect(lists()).toEqual([]);
    expect(sweep.helped).toHaveLength(1);
    expect(sweep.helped[0].match(/^- Todo /gm)).toHaveLength(6);
  });

  test('an empty list sends nothing', async () => {
    await sweep(T0 + DAY);
    expect(lists()).toEqual([]);
  });

  test('a step on the list for one day opens one human card, and no second card', async () => {
    add('todo-1');
    await woken(T0);
    await sweep(T0 + DAY - MINUTE);
    expect(cards()).toEqual([]);
    await sweep(T0 + DAY);
    expect(cards()).toEqual([
      {
        text: '"Ship it" has not moved for a day; it has no instruction yet; let Neo take it up now',
        todos: [],
        state: 'open',
      },
    ]);
    store.answerQuestion(
      store.listQuestions('ask-1')[0],
      ['Let Neo handle it now'],
      'button',
      T0 + DAY + MINUTE
    );
    await sweep(T0 + 3 * DAY);
    expect(cards()).toHaveLength(1);
  });

  test('only an open question for this todo covers its notification', async () => {
    add('todo-1');
    add('todo-2');
    store.askQuestion(
      'region',
      'ask-1',
      {
        text: 'Which region?',
        kind: 'reply',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todos: ['todo-1'],
      },
      T0
    );
    expect(await store.read('hasOpenQuestion', 'todo-1')).toBe(true);
    expect(await store.read('hasOpenQuestion', 'todo-2')).toBe(false);
    expect(await store.read('hasOpenQuestion', 'missing')).toBe(false);
    store.answerQuestion(store.listQuestions('ask-1')[0], ['East'], 'button', T0 + MINUTE);
    expect(await store.read('hasOpenQuestion', 'todo-1')).toBe(false);
  });

  test('a stuck step whose matter already has an open card raises that card once and opens none', async () => {
    add('todo-1');
    store.askQuestion(
      'other-card',
      'ask-1',
      {
        text: 'Which region?',
        kind: 'reply',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todos: [],
      },
      T0
    );
    await woken(T0);
    await sweep(T0 + DAY);
    await sweep(T0 + 2 * DAY);
    expect(cards().map(({ text }) => text)).toEqual(['Which region?']);
    expect(posts).toEqual([
      {
        id: expect.any(String),
        cardId: 'other-card',
        status:
          '"Ship it" has not moved for a day; it has no instruction yet; this question still needs your answer',
        statusCodes: [
          { code: 'question.overdueStep', params: { title: 'Ship it' } },
          { code: 'question.stuck.work_missing', params: {} },
          { code: 'question.overdueWaiting', params: {} },
        ],
      },
    ]);
  });

  test('a raise the chat refuses opens the one-day card instead, once', async () => {
    sweep = createNeoStepSweep(
      db,
      store,
      ROOT,
      {
        sessions,
        packs: () => [],
        limits: () => ({ running: 6, perGroup: 3 }),
        scan: async () => [],
        tell: createNeoAttention({
          kinds: () => NEO_ATTENTION_KINDS,
          read: () => ({ covered: false, latestReportAt: null }),
          ...neoAttentionDelivery(db, () => ROOT),
          dropped: () => {},
        }),
        failed: (_event, error) => {
          throw error;
        },
      },
      { posted: () => false, post: async () => false }
    );
    add('todo-1');
    store.askQuestion(
      'other-card',
      'ask-1',
      {
        text: 'Which region?',
        kind: 'reply',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todos: [],
      },
      T0
    );
    await woken(T0);
    await sweep(T0 + DAY);
    await sweep(T0 + 2 * DAY);
    expect(cards().map(({ text }) => text)).toEqual([
      'Which region?',
      expect.stringContaining('"Ship it" has not moved for a day'),
    ]);
  });

  test('the stuck-card plan raises an unraised card, opens one only when the matter has none, never both', () => {
    const entry = (id: string) => ({ id, title: id, since: T0, reason: 'work_missing' as const });
    const raised = new Set(['seen']);
    expect(
      planNeoStuckCards(
        [entry('fresh'), entry('seen'), entry('bare'), entry('carded'), entry('gone')],
        new Map([
          ['fresh', { opened: false, open: ['seen', 'new'], raised }],
          ['seen', { opened: false, open: ['seen'], raised }],
          ['bare', { opened: false, open: [], raised }],
          ['carded', { opened: true, open: [], raised }],
        ])
      )
    ).toEqual({ raise: [{ entry: entry('fresh'), cardId: 'new' }], open: [entry('bare')] });
    expect(
      planNeoStuckCards(
        [entry('one'), entry('two')],
        new Map([
          ['one', { opened: false, open: ['shared'], raised: new Set<string>() }],
          ['two', { opened: false, open: ['shared'], raised: new Set<string>() }],
        ])
      )
    ).toEqual({ raise: [{ entry: entry('one'), cardId: 'shared' }], open: [] });
  });

  test("the card does not park the step: it stays on Neo's list and Neo can move it", async () => {
    add('todo-1');
    await woken(T0);
    await sweep(T0 + DAY);
    await sweep(T0 + DAY + 30 * MINUTE);
    expect(lists().at(-1)).toContain('(todo-1)');
    expect(store.getTodo('todo-1')).toMatchObject({ state: 'todo', blockedBy: null });
    store.updateTodo(store.getTodo('todo-1')!, { instruction: 'Go.' }, T0 + DAY + 31 * MINUTE);
    expect(cards().map((card) => card.state)).toEqual(['open']);
  });

  test.each([
    ['removed', { state: 'removed' }],
    ['done', { state: 'done', finishedAt: T0 + DAY + MINUTE }],
  ] as const)('a carded step that is %s closes its card', async (_name, change) => {
    add('todo-1');
    await woken(T0);
    await sweep(T0 + DAY);
    store.updateTodo(store.getTodo('todo-1')!, change, T0 + DAY + MINUTE);
    expect(cards().map((card) => card.state)).toEqual(['retired']);
  });

  test('a card Neo retires is never reopened for the same step', async () => {
    add('todo-1');
    await woken(T0);
    await sweep(T0 + DAY);
    store.retireQuestion(store.listQuestions('ask-1')[0], 'Neo took it', null, T0 + DAY + MINUTE);
    await sweep(T0 + 3 * DAY);
    expect(cards().map((card) => card.state)).toEqual(['retired']);
  });

  test('a step back with Neo after its card was answered waits a day from the answer', async () => {
    add('todo-1');
    store.askQuestion(
      'neo-card',
      'ask-1',
      {
        text: 'Which cache?',
        kind: 'reply',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todos: ['todo-1'],
      },
      T0 + MINUTE
    );
    store.answerQuestion(store.getQuestion('neo-card')!, 'Redis', 'chat', T0 + 2 * DAY);
    await woken(T0 + 2 * DAY + 5 * MINUTE);
    expect(cards()).toHaveLength(1);
    await sweep(T0 + 3 * DAY);
    expect(cards()).toHaveLength(2);
  });

  test('a step back with Neo after its hold was released waits a day from the release', async () => {
    add('todo-1');
    const held = store.updateTodo(
      store.getTodo('todo-1')!,
      { state: 'blocked', blockedBy: 'held' },
      T0 + MINUTE
    );
    store.updateTodo(held, { state: 'todo', blockedBy: null }, T0 + 2 * DAY);
    await woken(T0 + 2 * DAY + 5 * MINUTE);
    expect(cards()).toEqual([]);
    await sweep(T0 + 3 * DAY);
    expect(cards()).toHaveLength(1);
  });
});
