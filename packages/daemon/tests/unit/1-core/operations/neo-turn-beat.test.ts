import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { NEO_ATTENTION_KINDS } from '../../../../src/lib/neo/attention/decide.ts';
import { createNeoAttentionSweep } from '../../../../src/lib/neo/attention/sweep.ts';
import {
  createNeoAttention,
  neoAttentionDelivery,
} from '../../../../src/lib/neo/attention/tell.ts';
import { neoTurnEffects } from '../../../../src/lib/neo/attention/turn-beat.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import {
  NeoAskTodoRepository,
  type NeoTodoDraft,
} from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { neoTurnMarkShown } from '../../../../src/storage/repositories/neo-turn-list-worker.ts';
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

describe('the Neo turn list beat and one-day card', () => {
  let db: Database;
  let store: NeoAskTodoRepository;
  let sessions: NeoTodoSessionRepository;
  let sweep: (now: number) => Promise<void>;

  const lists = () =>
    (
      db.prepare("SELECT payload FROM job_queue WHERE queue = 'mailbox'").all() as {
        payload: string;
      }[]
    )
      .map((row) => String(JSON.parse(row.payload).message.message.content))
      .filter((text) => text.startsWith('Steps waiting on your next move'));
  const cards = () =>
    store.listQuestions('ask-1').map(({ text, todos, state }) => ({ text, todos, state }));
  const add = (id: string, title = 'Ship it', at = T0) =>
    store.addTodo(id, 'ask-1', { ...draft, title, approvedAt: at }, at);

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    store = new NeoAskTodoRepository(db);
    store.openAsk({
      id: 'ask-1',
      title: 'Cache layer',
      request: 'Build the cache layer',
      sessionId: ROOT,
      projectId: null,
      originMessageId: null,
      createdAt: T0,
    });
    sessions = new NeoTodoSessionRepository(db);
    const run = gatewayFor(db).run.bind(gatewayFor(db));
    sweep = createNeoAttentionSweep({
      sessions,
      packs: () => [],
      limits: () => ({ running: 6, perGroup: 3 }),
      scan: async () => [],
      tell: createNeoAttention({
        kinds: () => NEO_ATTENTION_KINDS,
        read: () => ({ covered: false, latestReportAt: null }),
        ...neoAttentionDelivery(
          db,
          () => ROOT,
          () => false
        ),
        dropped: () => {},
      }),
      failed: (_event, error) => {
        throw error;
      },
      turns: neoTurnEffects(store, run),
    });
  });
  afterEach(() => db.close());

  test('ten steps waiting on Neo are one list message per 30 minutes', async () => {
    for (let index = 0; index < 10; index++) add(`todo-${index}`, `Step ${index}`);
    await sweep(T0);
    await sweep(T0 + 10 * MINUTE);
    expect(lists()).toHaveLength(1);
    expect(lists()[0].split('\n')).toHaveLength(11);
    expect(lists()[0]).toContain('- Todo "Step 0" (todo-0): it has no instruction');
    await sweep(T0 + 30 * MINUTE);
    expect(lists()).toHaveLength(2);
  });

  test('the beat stays quiet while the list was shown less than 30 minutes ago', async () => {
    add('todo-1');
    await gatewayFor(db).run(neoTurnMarkShown, T0 - 5 * MINUTE);
    await sweep(T0);
    expect(lists()).toEqual([]);
    await sweep(T0 + 25 * MINUTE);
    expect(lists()).toHaveLength(1);
  });

  test('an empty list sends nothing', async () => {
    await sweep(T0 + DAY);
    expect(lists()).toEqual([]);
  });

  test('a step on the list for one day opens one human card, and no second card', async () => {
    add('todo-1');
    await sweep(T0 + DAY - MINUTE);
    expect(cards()).toEqual([]);
    await sweep(T0 + DAY);
    expect(cards()).toEqual([
      {
        text: 'Neo has not moved "Ship it" (todo-1) for a day: it has no instruction. What should happen to it?',
        todos: ['todo-1'],
        state: 'open',
      },
    ]);
    const [card] = store.listQuestions('ask-1');
    store.answerQuestion(card, 'Leave it for now', 'chat', T0 + DAY + MINUTE);
    await sweep(T0 + 3 * DAY);
    expect(cards()).toHaveLength(1);
  });

  test('removing a carded step closes its card', async () => {
    add('todo-1');
    await sweep(T0 + DAY);
    store.updateTodo(store.getTodo('todo-1')!, { state: 'removed' }, T0 + DAY + MINUTE);
    expect(cards().map((card) => card.state)).toEqual(['retired']);
  });

  test.each([
    ['started', { state: 'doing', startedAt: T0 + DAY + MINUTE }],
    ['finished', { state: 'done', finishedAt: T0 + DAY + MINUTE }],
  ] as const)('a carded step that Neo %s closes its card', async (_name, change) => {
    add('todo-1');
    await sweep(T0 + DAY);
    store.updateTodo(store.getTodo('todo-1')!, change, T0 + DAY + MINUTE);
    expect(cards().map((card) => card.state)).toEqual(['retired']);
  });

  test('a running step whose worker went idle keeps its card while others change', async () => {
    const ref = { adapter: 'hyperneo', id: 'worker-1' };
    add('todo-1');
    sessions.create('todo-1', { verb: 'send', ref });
    sessions.recordRef('todo-1', ref, T0);
    store.updateTodo(store.getTodo('todo-1')!, { state: 'doing', startedAt: T0 }, T0);
    sessions.recordNudge('todo-1', { since: T0, nudges: 0, live: 'done' });
    add('todo-2', 'Other step', T0 + DAY);
    await sweep(T0 + DAY);
    expect(cards().map((card) => card.todos)).toEqual([['todo-1']]);
    store.updateTodo(store.getTodo('todo-2')!, { instruction: 'Go.' }, T0 + DAY + MINUTE);
    expect(cards().map((card) => card.state)).toEqual(['open']);
    store.updateTodo(
      store.getTodo('todo-1')!,
      {
        state: 'blocked',
        blockedBy: 'question',
        blockedReason: 'Waiting for the human to answer.',
        nextAction: 'Answer the question.',
      },
      T0 + DAY + 2 * MINUTE
    );
    expect(cards().map((card) => card.state)).toEqual(['open']);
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
    await sweep(T0 + 2 * DAY + 5 * MINUTE);
    expect(cards().filter((card) => card.state === 'open')).toEqual([]);
    await sweep(T0 + 3 * DAY);
    expect(
      cards()
        .filter((card) => card.state === 'open')
        .map((card) => card.todos)
    ).toEqual([['todo-1']]);
  });

  test('a step back with Neo after its hold was released waits a day from the release', async () => {
    add('todo-1');
    const held = store.updateTodo(
      store.getTodo('todo-1')!,
      { state: 'blocked', blockedBy: 'held' },
      T0 + MINUTE
    );
    store.updateTodo(held, { state: 'todo', blockedBy: null }, T0 + 2 * DAY);
    await sweep(T0 + 2 * DAY + 5 * MINUTE);
    expect(cards()).toEqual([]);
    await sweep(T0 + 3 * DAY);
    expect(cards().map((card) => card.todos)).toEqual([['todo-1']]);
  });

  test('a step that moved on and came back can be carded again a day later', async () => {
    add('todo-1');
    await sweep(T0 + DAY);
    const started = store.updateTodo(
      store.getTodo('todo-1')!,
      { state: 'doing', startedAt: T0 + DAY + MINUTE },
      T0 + DAY + MINUTE
    );
    store.updateTodo(
      started,
      { state: 'blocked', blockedBy: 'failure', blockedReason: 'CI failed.' },
      T0 + DAY + 2 * MINUTE
    );
    await sweep(T0 + DAY + 5 * MINUTE);
    expect(cards().map((card) => card.state)).toEqual(['retired']);
    await sweep(T0 + 2 * DAY + 5 * MINUTE);
    expect(cards().map((card) => card.state)).toEqual(['retired', 'open']);
  });

  test('Neo writing the missing instruction closes the card', async () => {
    add('todo-1');
    await sweep(T0 + DAY);
    store.updateTodo(store.getTodo('todo-1')!, { instruction: 'Go.' }, T0 + DAY + MINUTE);
    expect(cards().map((card) => card.state)).toEqual(['retired']);
  });

  test('an answered card is the only card its step gets', async () => {
    add('todo-1');
    await sweep(T0 + DAY);
    store.answerQuestion(store.listQuestions('ask-1')[0], 'Retry it', 'chat', T0 + DAY + MINUTE);
    store.updateTodo(
      store.getTodo('todo-1')!,
      { state: 'blocked', blockedBy: 'failure', blockedReason: 'CI failed.' },
      T0 + DAY + 2 * MINUTE
    );
    await sweep(T0 + DAY + 5 * MINUTE);
    expect(cards().map((card) => card.state)).toEqual(['answered']);
    await sweep(T0 + 3 * DAY);
    expect(cards().map((card) => card.state)).toEqual(['answered']);
  });

  test('a card Neo retires is not reopened until a day after it opened', async () => {
    add('todo-1');
    await sweep(T0 + DAY);
    store.retireQuestion(
      store.listQuestions('ask-1')[0],
      'Neo took it back',
      null,
      T0 + DAY + MINUTE
    );
    await sweep(T0 + DAY + 5 * MINUTE);
    expect(cards().map((card) => card.state)).toEqual(['retired']);
    await sweep(T0 + 2 * DAY);
    expect(cards().map((card) => card.state)).toEqual(['retired', 'open']);
  });

  test('a step under an open card leaves the list', async () => {
    add('todo-1');
    add('todo-2', 'Other step', T0 + DAY);
    await sweep(T0 + DAY);
    expect(cards().map((card) => card.todos)).toEqual([['todo-1']]);
    expect(lists()).toHaveLength(1);
    expect(lists()[0]).not.toContain('todo-1');
    expect(lists()[0]).toContain('(todo-2)');
  });
});
