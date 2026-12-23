import { createNeoStepSweep } from '../../helpers/neo-service.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { NEO_ATTENTION_KINDS } from '../../../../src/lib/neo/attention/decide.ts';
import { neoTurnListOf } from '../../../../src/lib/neo/attention/sweep.ts';
import type { NeoTurnEntry } from '../../../../src/lib/neo/attention/turn-list.ts';
import { stepCardDraft } from '../../helpers/step-card.ts';
import { openHumanCard } from '../../../../src/lib/neo/human-card.ts';
import {
  createNeoAttention,
  neoAttentionDelivery,
} from '../../../../src/lib/neo/attention/tell.ts';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract.ts';
import {
  NeoAskTodoRepository,
  type NeoTodoDraft,
} from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const HOUR = 3_600_000;
const T0 = 1_000_000;
const ROOT = 'neo:root';
const draft: NeoTodoDraft = {
  title: 'Ship it',
  doneWhen: 'Shipped',
  check: null,
  named: null,
  instruction: 'Ship the change.',
  approvedAt: T0,
  dependsOn: [],
};
const ref = { adapter: 'hyperneo', id: 'worker-1' };

describe('the Neo attention sweep', () => {
  let db: Database;
  let store: NeoAskTodoRepository;
  let sessions: NeoTodoSessionRepository;
  let packs: NeoPack[];
  let limits: { running: number; perGroup: number };
  let sweep: ReturnType<typeof createNeoStepSweep>;

  const wakes = () =>
    (
      db.prepare("SELECT payload FROM job_queue WHERE queue = 'mailbox'").all() as {
        payload: string;
      }[]
    ).map((row) => String(JSON.parse(row.payload).message.message.content));
  const digests = () =>
    (
      db
        .prepare(
          "SELECT payload FROM job_queue WHERE queue = 'neo_notes' AND json_extract(payload, '$.neoAttention.kind') != 'neo.turn_list'"
        )
        .all() as {
        payload: string;
      }[]
    ).map((row) => String(JSON.parse(row.payload).message.message.content));
  const add = (id: string, change: Partial<NeoTodoDraft> = {}) =>
    store.addTodo(id, 'ask-1', { ...draft, ...change }, T0);
  const started = (todo: NeoTodo, live: string) => {
    sessions.create(todo.id, { verb: 'send', ref });
    sessions.recordRef(todo.id, ref, T0);
    store.updateTodo(todo, { state: 'doing', startedAt: T0 }, T0);
    sessions.recordNudge(todo.id, { since: T0, nudges: 0 });
    stored(todo.id, live);
    return store.getTodo(todo.id)!;
  };
  const stored = (todoId: string, live: string | undefined) =>
    db
      .prepare('UPDATE neo_todo_sessions SET live_status = ?, live_since = ? WHERE todo_id = ?')
      .run(live ?? null, T0, todoId);
  const failed = (todo: NeoTodo, at = T0) =>
    store.updateTodo(
      todo,
      { state: 'blocked', blockedBy: 'failure', blockedReason: 'CI keeps failing.' },
      at
    );

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    store = new NeoAskTodoRepository(db);
    sessions = new NeoTodoSessionRepository(db);
    db.prepare(
      'INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)'
    ).run(
      ROOT,
      'Neo',
      'general',
      '/synthetic',
      new Date(T0).toISOString(),
      new Date(T0).toISOString(),
      'active',
      '{}',
      '{}'
    );
    store.openMatter({
      id: 'ask-1',
      title: 'Cache layer',
      request: 'Build the cache layer',
      sessionId: ROOT,
      projectId: null,
      originMessageId: null,
      createdAt: T0,
    });
    packs = [];
    limits = { running: 6, perGroup: 3 };
    sweep = createNeoStepSweep(db, store, ROOT, {
      sessions,
      packs: () => packs,
      limits: () => limits,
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
    });
  });
  afterEach(() => db.close());

  describe('neoTurnListOf', () => {
    const finished: NeoTurnEntry = {
      id: 'ask-1',
      askId: 'ask-1',
      title: 'Cache layer',
      reason: 'ask_finished',
      since: T0 + HOUR,
    };
    const gap: NeoTurnEntry = {
      id: 'plan',
      askId: 'ask-1',
      title: 'Ship it',
      reason: 'follow_up_missing',
      since: T0,
    };
    test.each<[string, boolean, boolean, boolean, NeoTurnEntry[]]>([
      ['no finished ask or follow-up gap', false, false, false, []],
      ['finished ask waiting for settlement', true, false, false, [finished]],
      ['follow-up gap while other work remains', false, true, false, [gap]],
      ['follow-up gap takes precedence over settlement', true, true, false, [gap]],
      ['a dependent todo closes the gap', false, true, true, []],
    ])('%s', (_name, allFinished, producesFollowUp, hasDependent, expected) => {
      const ask = store.getMatter('ask-1')!;
      const plan = {
        ...add('plan', { producesFollowUp }),
        state: 'done' as const,
        finishedAt: T0,
        updatedAt: T0 + HOUR,
      };
      const family = allFinished
        ? [plan]
        : [plan, add('build', { dependsOn: hasDependent ? [plan.id] : [] })];
      expect(
        neoTurnListOf(
          [],
          {
            cards: [],
            followUpAsks: [{ ask, family }],
            finishedAsks: allFinished
              ? [
                  {
                    id: ask.id,
                    title: ask.title,
                    since: T0 + HOUR,
                    updatedAt: T0 + HOUR,
                    sessionId: ROOT,
                  },
                ]
              : [],
          },
          T0 + 3 * HOUR
        )
      ).toEqual(expected);
    });
  });

  describe('goals', () => {
    const goal = async (id: string) => {
      if (id !== 'ask-1')
        store.openMatter({
          id,
          title: id,
          request: id,
          sessionId: ROOT,
          projectId: null,
          originMessageId: null,
          createdAt: T0,
        });
      const todo = store.addTodo(`${id}-step`, id, draft, T0);
      store.updateTodo(todo, { state: 'done', finishedAt: T0 }, T0);
      await store.editMatter({ id, sessionId: ROOT }, 'done_when', `${id} has 100 users`, T0);
    };

    test('each finished goal gets its own round at once', async () => {
      await goal('ask-1');
      await goal('ask-2');
      await sweep(T0 + 1);
      expect(sweep.goals.rounds).toEqual([
        { goalId: 'ask-1', text: expect.stringContaining('done when: ask-1 has 100 users') },
        { goalId: 'ask-2', text: expect.stringContaining('done when: ask-2 has 100 users') },
      ]);
      expect(sweep.goals.rounds[0].text).not.toContain('ask-2');
    });

    test('a round that left no next step is retried, but not while it still runs', async () => {
      await goal('ask-1');
      await sweep(T0 + 1);
      await sweep(T0 + HOUR / 4);
      expect(sweep.goals.rounds).toHaveLength(1);
      sweep.goals.running.add('ask-1');
      await sweep(T0 + HOUR);
      expect(sweep.goals.rounds).toHaveLength(1);
      sweep.goals.running.clear();
      await sweep(T0 + HOUR);
      expect(sweep.goals.rounds).toHaveLength(2);
    });

    test('an open card holds the goal and its answer starts the next round', async () => {
      await goal('ask-1');
      await sweep(T0 + 1);
      const card = store.askQuestion(
        'met',
        'ask-1',
        {
          text: 'Is the goal met?',
          kind: 'yesno',
          options: null,
          multiple: false,
          noLabel: 'No',
          yesLabel: 'Yes',
          confirm: null,
        },
        T0 + 2
      );
      await sweep(T0 + HOUR);
      expect(sweep.goals.rounds).toHaveLength(1);
      store.answerQuestion(card, 'no', 'button', T0 + HOUR);
      await sweep(T0 + HOUR + 1);
      expect(sweep.goals.rounds).toHaveLength(2);
    });
  });

  test('a failed todo with an idle worker is one message to Neo', async () => {
    failed(started(add('todo-1'), 'done'));
    await sweep(T0 + 10 * 60_000);
    await sweep(T0 + 15 * 60_000);
    expect(wakes()).toEqual([expect.stringContaining('- Todo "Ship it" (todo-1): it failed')]);
  });

  test('a todo with no start target after its prerequisite finished wakes Neo', async () => {
    store.updateTodo(add('first'), { state: 'done', finishedAt: T0 }, T0);
    add('todo-1', { dependsOn: ['first'] });
    await sweep(T0 + 10 * 60_000);
    expect(wakes()).toEqual([
      expect.stringContaining(
        '- Todo "Ship it" (todo-1): it is ready and the daemon cannot start it'
      ),
    ]);
  });

  test('a todo waiting on an unfinished prerequisite is no message', async () => {
    add('first');
    add('todo-1', { instruction: null, dependsOn: ['first'] });
    sessions.create('first', { verb: 'start', adapter: 'hyperneo' } as never);
    await sweep(T0);
    expect(wakes()).toEqual([]);
  });

  test.each([
    ['the queue would start now', { running: 6, perGroup: 3 }],
    ['the queue holds at its limit', { running: 0, perGroup: 0 }],
  ])('a todo with a start target that %s is the daemon’s', async (_name, set) => {
    limits = set;
    const todo = add('todo-1');
    sessions.create(todo.id, { verb: 'start', adapter: 'hyperneo' } as never);
    await sweep(T0);
    expect(wakes()).toEqual([]);
  });

  test('an idle worker with an open pull request is the pack’s', async () => {
    started(add('todo-1'), 'done');
    packs = [
      {
        id: 'coding',
        todos: { waiting: async (todos: NeoTodo[]) => new Set(todos.map((todo) => todo.id)) },
      } as never,
    ];
    await sweep(T0);
    expect(wakes()).toEqual([]);
  });

  test('an idle worker with nothing to wait on wakes Neo', async () => {
    started(add('todo-1'), 'stopped');
    await sweep(T0 + 10 * 60_000);
    expect(wakes()).toEqual([
      expect.stringContaining(
        '- Todo "Ship it" (todo-1): its worker is idle and nothing is pending'
      ),
    ]);
  });

  test.each(['running', 'queued', undefined])(
    'a worker whose last status is %s is no message',
    async (live) => {
      const todo = started(add('todo-1'), 'done');
      stored(todo.id, live);
      await sweep(T0);
      expect(wakes()).toEqual([]);
    }
  );

  test('a todo Neo holds, one under an open card and an unapproved one are no message', async () => {
    store.updateTodo(
      started(add('held'), 'done'),
      { state: 'blocked', blockedBy: 'held', blockedReason: 'Human said wait.' },
      T0
    );
    const covered = failed(started(add('covered'), 'done'));
    store.askQuestion(
      'card',
      'ask-1',
      {
        text: 'Retry?',
        kind: 'choice',
        options: ['Retry', 'Remove'],
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todos: [covered.id],
      },
      T0
    );
    add('unapproved', { approvedAt: null, instruction: null });
    await sweep(T0);
    expect(wakes()).toEqual([]);
  });

  test('an unapproved todo nobody was asked about is one digest line, and one more a day later', async () => {
    add('unapproved', { approvedAt: null });
    const line =
      'Todo "Ship it" (unapproved) cannot start: it was not approved. Review it with neo.todo.read.';
    await sweep(T0);
    await sweep(T0 + 5 * 60_000);
    expect(digests()).toEqual([line]);
    for (const hours of [24, 25, 48, 72]) await sweep(T0 + hours * HOUR);
    expect(digests()).toEqual([line, line]);
    expect(wakes()).toEqual([]);
  });

  test('an unapproved todo under an open card, and one the queue will start, are not told', async () => {
    const asked = add('asked', { approvedAt: null });
    store.askQuestion(
      'card',
      'ask-1',
      {
        text: 'Start it?',
        kind: 'choice',
        options: ['Start', 'Remove'],
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todos: [asked.id],
      },
      T0
    );
    sessions.create(add('queued').id, {
      verb: 'start',
      adapter: 'hyperneo',
      place: { machine: 'laptop', name: 'repo', folder: '/repo' },
    });
    await sweep(T0);
    expect([wakes(), digests()]).toEqual([[], []]);
  });

  test('a check-only todo with no instruction reaches Neo after ten minutes and the helper on the next reminder', async () => {
    add('todo-1', {
      instruction: null,
      check: { pack: 'coding', kind: 'pr_merged', params: { urls: ['https://x/pull/1'] } },
    });
    const sent: number[] = [];
    for (let minutes = 10; minutes <= 2 * 60; minutes += 40) {
      const before = wakes().length;
      await sweep(T0 + minutes * 60_000);
      if (wakes().length > before) sent.push(minutes);
    }
    expect(sent).toEqual([10, 90]);
    expect(sweep.helped).toEqual([expect.stringContaining('(todo-1): it has no instruction')]);
    expect(wakes()[0]).toEqual(
      expect.stringContaining('- Todo "Ship it" (todo-1): it has no instruction')
    );
  });

  test('a check-only todo whose pull request is still open reaches Neo after ten minutes', async () => {
    packs = [
      {
        id: 'coding',
        todos: { waiting: async (todos: NeoTodo[]) => new Set(todos.map((todo) => todo.id)) },
      } as never,
    ];
    add('todo-1', {
      instruction: null,
      check: { pack: 'coding', kind: 'pr_merged', params: { urls: ['https://x/pull/1'] } },
    });
    const sent: number[] = [];
    await sweep(T0 + 10 * 60_000);
    expect(wakes()).toEqual([
      expect.stringContaining('- Todo "Ship it" (todo-1): it has no instruction'),
    ]);
  });

  test.each([
    ['still Neo’s after the card closes', 'failed', 'answer', [0, 1, 1, 2]],
    ['resumed by its worker', 'running', 'answer', [0, 0, 0, 0]],
    ['still covered by another open card', 'failed', 'covered', [0, 0, 0, 0]],
    ['under a card the human holds', 'failed', 'held', [0, 0, 0, 0]],
  ] as const)('a daemon card open at deploy: a todo %s', async (_name, worker, close, expected) => {
    const todo =
      worker === 'running'
        ? started(add('todo-1'), 'running')
        : failed(started(add('todo-1'), 'done'));
    const card = openHumanCard(
      store,
      'old-card',
      'ask-1',
      {
        ...(worker === 'running'
          ? stepCardDraft([todo])
          : {
              text: `Retry "${todo.title}"?`,
              kind: 'choice' as const,
              options: ['Retry', 'Leave it'],
              multiple: false,
              noLabel: null,
              yesLabel: null,
              todos: [todo.id],
            }),
        todoId: todo.id,
      },
      T0
    );
    const told: number[] = [];
    const at = async (hours: number) => {
      await sweep(T0 + hours * HOUR);
      await sweep(T0 + hours * HOUR);
      told.push(wakes().length);
    };
    await at(5);
    if (close === 'covered')
      store.askQuestion(
        'neo-card',
        'ask-1',
        {
          text: 'Which host?',
          kind: 'choice',
          options: ['Staging', 'Production'],
          multiple: false,
          noLabel: null,
          yesLabel: null,
          todos: [todo.id],
        },
        T0 + 5 * HOUR
      );
    if (close === 'held') store.holdQuestion(card.id, true, crypto.randomUUID(), T0 + 5 * HOUR);
    else
      store.answerQuestion(
        store.getQuestion(card.id)!,
        [worker === 'running' ? 'Resume' : 'Retry'],
        'button',
        T0 + 5 * HOUR
      );
    await at(5);
    await at(6);
    await at(24);
    expect(told).toEqual([...expected]);
  });

  test('tracked work that was never approved stays on Neo’s list when its worker is idle', async () => {
    started(add('tracked', { approvedAt: null, instruction: 'Review the host choice.' }), 'done');
    await sweep(T0 + 10 * 60_000);
    expect(wakes()).toEqual([
      expect.stringContaining(
        '- Todo "Ship it" (tracked): its worker is idle and nothing is pending'
      ),
    ]);
  });

  test('a finished todo that produces follow-up work stays on the recurring list', async () => {
    const plan = add('todo-plan', { title: 'Write the plan', producesFollowUp: true });
    sessions.create(plan.id, { verb: 'start', adapter: 'hyperneo' } as never);
    await sweep(T0);
    expect(wakes()).toEqual([]);
    store.updateTodo(plan, { state: 'done', finishedAt: T0 }, T0);
    await sweep(T0 + 10 * 60_000);
    await sweep(T0 + 50 * 60_000);
    expect(wakes()).toHaveLength(2);
    expect(
      wakes().every((text) =>
        text.includes(
          '- Todo "Write the plan" (todo-plan): it has no follow-up todo, add the follow-up with neo.todo.add'
        )
      )
    ).toBe(true);
    add('todo-build', { title: 'Build it', approvedAt: null, dependsOn: ['todo-plan'] });
    await sweep(T0 + 4 * HOUR);
    expect(wakes()).toHaveLength(2);
  });

  test('a finished ask is listed until settled', async () => {
    store.updateTodo(add('todo-1'), { state: 'done', finishedAt: T0 }, T0);
    await sweep(T0 + 10 * 60_000);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]).toContain('Ask "Cache layer" (ask-1): all todos are finished');
    store.settleMatter(store.getMatter('ask-1')!, 'done', 'Shipped', T0);
    await sweep(T0 + HOUR);
    expect(wakes()).toHaveLength(1);
  });

  test('a settled ask raises nothing', async () => {
    const plan = add('todo-plan', { producesFollowUp: true });
    store.updateTodo(plan, { state: 'done', finishedAt: T0 }, T0);
    failed(started(add('todo-1'), 'done'));
    store.settleMatter(store.getMatter('ask-1')!, 'dropped', 'Not needed', T0);
    await sweep(T0);
    expect(wakes()).toEqual([]);
  });
});
