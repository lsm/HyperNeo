import { workerIdentity } from '@hyperneo/shared/types/worker-identity';
import { describe, expect, test } from 'bun:test';
import type {
  NeoAsk,
  NeoAskEntry,
  NeoQuestion,
  NeoTodo,
  NeoTodoEntry,
} from '@hyperneo/shared/types/neo-ask';
import {
  createNeoDoneTodosOperations,
  createNeoMatterReadOperations,
  createNeoTodoReadOperation,
  neoMatterEntryState,
  neoSnapshotMatterEntries,
  neoTodoStatusLine,
  neoWorkCounts,
  projectNeoMatterEntries,
  summarizeNeoMatterEntry,
} from '../../../../src/lib/neo/matter-entries.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import {
  NeoTodoSessionRepository,
  neoSafeSessionLink,
} from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';

import { NEO_TODO_STALLED_CARD_TAIL } from '../../../../src/lib/neo/todo-state.ts';
import { todoEvidenceFile } from '../../../../src/lib/work-locations.ts';

const todo = (patch: Partial<NeoTodo>): NeoTodo =>
  ({
    id: 't',
    title: 'T',
    state: 'todo',
    reason: null,
    report: null,
    evidence: null,
    ...patch,
  }) as NeoTodo;
const ask = (status: NeoAsk['status'] = 'open') => ({ status }) as NeoAsk;
const question = (state: NeoQuestion['state']) => ({ state }) as NeoQuestion;

describe('human-facing completion conditions', () => {
  test('keeps custom wording on a todo with an assigned evidence check', () => {
    const original = todo({
      askId: 'ask',
      doneWhen: 'The human has reviewed the summary.',
      check: { pack: 'core', kind: 'evidence', params: { path: todoEvidenceFile('t') } },
    });
    const [entry] = projectNeoMatterEntries(
      [{ id: 'ask', status: 'open' } as NeoAsk],
      { todos: [original], questions: [], links: new Map() },
      []
    );
    expect(entry.todos[0].doneWhen).toBe(original.doneWhen);
  });

  test.each(['assigned', 'external', 'different-todo', 'different-pack', 'no-check'])(
    'projects %s evidence without changing the stored completion',
    (kind) => {
      const path = todoEvidenceFile(kind === 'different-todo' ? 'other' : 't');
      const original = todo({
        askId: 'ask',
        doneWhen: `File ${path} exists.`,
        check:
          kind === 'no-check'
            ? null
            : {
                pack: kind === 'different-pack' ? 'custom' : 'core',
                kind: 'evidence',
                params: { path: kind === 'external' ? '/results/report.md' : path },
              },
      });
      const [entry] = projectNeoMatterEntries(
        [{ id: 'ask', status: 'open' } as NeoAsk],
        { todos: [original], questions: [], links: new Map() },
        []
      );
      expect(entry.todos[0].doneWhen).toBe(kind === 'assigned' ? '' : original.doneWhen);
      expect(entry.todos[0].check).toEqual(original.check);
      expect(original.doneWhen).toContain(path);
    }
  );
});

function facts(store: NeoAskTodoRepository, sessions: NeoTodoSessionRepository, asks: NeoAsk[]) {
  const ids = asks.map((ask) => ask.id);
  const todos = store.listTodosForMatters(ids);
  return {
    todos,
    questions: store.listQuestionsForMatters(ids),
    links: sessions.readLinksForTodos(todos.map((todo) => todo.id)),
  };
}

describe('blocked todo cards', () => {
  test('show the reason over the pack line, and only an open question puts the ask in waiting', () => {
    const blocked = todo({ state: 'blocked', blockedReason: 'CI keeps failing' });
    expect(neoTodoStatusLine(blocked, [], { status: '#3 CI failing', statusCodes: [] })).toEqual({
      status: 'Blocked: CI keeps failing',
      statusCodes: [{ code: 'todo.blocked', params: { reason: 'CI keeps failing' } }],
    });
    const held = todo({ state: 'blocked', blockedBy: 'held' });
    expect(neoMatterEntryState(ask(), [held], [])).toBe('doing');
    expect(neoWorkCounts([held], [], [])).toEqual({ needsYou: 0, neoUnhandled: 0 });
    expect(neoMatterEntryState(ask(), [blocked, todo({ state: 'done' })], [])).toBe('doing');
    expect(neoMatterEntryState(ask(), [blocked], [question('open')])).toBe('waiting');
  });
});

describe('neoTodoStatusLine', () => {
  const next = todo({ id: 'n', title: 'Claude Code 新会话' });
  const coded = (status: string, code: string, params: Record<string, string> = {}) => ({
    status,
    statusCodes: [{ code, params }],
  });
  const text = (status: string) => ({ status, statusCodes: [] });
  const packLine = coded('#103 open, waiting on CI', 'todo.pr.waitingCi', { pr: '#103' });

  test('a todo not started yet', () => {
    expect(neoTodoStatusLine(todo({}), [], null)).toEqual(coded('Not started', 'todo.notStarted'));
  });

  test('a todo being worked on', () => {
    expect(neoTodoStatusLine(todo({ state: 'doing' }), [], null)).toEqual(
      coded('In progress', 'todo.doing')
    );
  });

  test('a step the human holds is on hold; a waiting step says what it waits for', () => {
    const paused = (blockedBy: 'held' | 'waiting') =>
      todo({ state: 'blocked', blockedBy, blockedReason: 'PR 12 merges', startedAt: null });
    expect(neoTodoStatusLine(paused('held'), [], null)).toEqual(coded('On hold', 'todo.held'));
    expect(neoTodoStatusLine(paused('waiting'), [], null)).toEqual(
      coded('Waiting: PR 12 merges', 'todo.waitingOn', { reason: 'PR 12 merges' })
    );
  });

  test('a step with an open pause or hold card says so instead of In progress', () => {
    const card = (cause: string, state: 'open' | 'answered' = 'open') => ({
      state,
      cause,
      todos: ['t'],
    });
    const running = todo({ id: 't', state: 'doing', startedAt: 1 });
    expect(neoTodoStatusLine(running, [], packLine, [card('pause')])).toEqual(
      coded('On hold', 'todo.held')
    );
    expect(neoTodoStatusLine(todo({ id: 't' }), [], null, [card('hold')])).toEqual(
      coded('On hold', 'todo.held')
    );
    expect(neoTodoStatusLine(running, [], null, [card('pause', 'answered')])).toEqual(
      coded('In progress', 'todo.doing')
    );
  });

  test('a session that stopped without a check', () => {
    expect(neoTodoStatusLine(todo({ state: 'doing', report: 'r', check: null }), [], null)).toEqual(
      coded('Turn finished; waiting for Neo to check', 'todo.awaitingNeo')
    );
  });

  test('a session that reported, with a check running', () => {
    expect(
      neoTodoStatusLine(
        todo({
          state: 'doing',
          report: 'r',
          check: { pack: 'coding', kind: 'pr_merged', params: {} },
        }),
        [],
        null
      )
    ).toEqual(coded('Session reported; checking', 'todo.checking'));
  });

  test('a todo blocked on its check reads as waiting, without the words written for Neo', () => {
    const blocked = {
      state: 'blocked' as const,
      blockedReason: 'check_unmet: "Merged" has not passed.',
    };
    expect(neoTodoStatusLine(todo({ ...blocked, blockedBy: 'check' }), [], null)).toEqual(
      coded('Waiting for its result', 'todo.waitingResult')
    );
    expect(
      neoTodoStatusLine(todo({ ...blocked, blockedBy: 'waiting' }), [], null).status
    ).toContain('check_unmet');
  });

  test('the pack line wins over the core state', () => {
    expect(neoTodoStatusLine(todo({ state: 'doing' }), [], packLine)).toEqual(packLine);
  });

  test('a done todo the session reported', () => {
    expect(neoTodoStatusLine(todo({ state: 'done', report: 'r' }), [], null)).toEqual(
      coded('Session says it is done', 'todo.reportedDone')
    );
  });

  test('a done todo with nothing reported', () => {
    expect(neoTodoStatusLine(todo({ state: 'done' }), [], null)).toEqual(
      coded('Done', 'todo.done')
    );
  });

  test('stored evidence stays as written, with no code', () => {
    expect(neoTodoStatusLine(todo({ state: 'done', evidence: '#102 已合并' }), [], null)).toEqual(
      text('#102 已合并')
    );
  });

  test('a replaced todo names its replacement, with the reason when there is one', () => {
    expect(
      neoTodoStatusLine(
        todo({ state: 'removed', replacedBy: 'n', reason: 'iOS-2 在 Desktop 里' }),
        [next],
        null
      )
    ).toEqual(
      coded('Replaced by "Claude Code 新会话": iOS-2 在 Desktop 里', 'todo.replaced.reason', {
        title: 'Claude Code 新会话',
        reason: 'iOS-2 在 Desktop 里',
      })
    );
    expect(neoTodoStatusLine(todo({ state: 'removed', replacedBy: 'n' }), [next], null)).toEqual(
      coded('Replaced by "Claude Code 新会话"', 'todo.replaced', { title: 'Claude Code 新会话' })
    );
  });

  test('a removed todo keeps its reason, or says removed', () => {
    expect(neoTodoStatusLine(todo({ state: 'removed', reason: '人说不用了' }), [], null)).toEqual(
      text('人说不用了')
    );
    expect(neoTodoStatusLine(todo({ state: 'removed' }), [], null)).toEqual(
      coded('Removed', 'todo.removed')
    );
  });
});

describe('neoMatterEntryState', () => {
  test('waiting beats doing, all done is done, and the ask status wins', () => {
    const doing = [todo({ state: 'doing' })];
    expect(neoMatterEntryState(ask(), doing, [question('open')])).toBe('waiting');
    expect(neoMatterEntryState(ask(), doing, [question('answered')])).toBe('doing');
    expect(
      neoMatterEntryState(ask(), [todo({ state: 'done' }), todo({ state: 'removed' })], [])
    ).toBe('done');
    expect(neoMatterEntryState(ask(), [todo({}), todo({ state: 'done' })], [])).toBe('todo');
    expect(neoMatterEntryState(ask(), [], [])).toBe('todo');
    expect(neoMatterEntryState(ask('dropped'), doing, [question('open')])).toBe('dropped');
  });

  test('an ask whose open cards are all held is not waiting', () => {
    const held = { state: 'open', heldAt: 5, todos: ['t'] } as NeoQuestion;
    const blocked = todo({ state: 'blocked', blockedBy: 'waiting' });
    expect(neoMatterEntryState(ask(), [blocked], [held])).toBe('doing');
    expect(neoMatterEntryState(ask(), [todo({})], [held])).toBe('todo');
    const restored = { state: 'open', heldAt: null, todos: ['t'] } as NeoQuestion;
    expect(neoMatterEntryState(ask(), [blocked], [restored])).toBe('waiting');
  });
});

describe('projectNeoMatterEntries', () => {
  test('projects todos with their links and questions per ask', () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    db.exec(
      "INSERT INTO neo_concerns (id, title, summary, context, revision, created_at, updated_at) VALUES ('p', 'P', '', '', 1, 1, 1)"
    );
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    const opened = store.openMatter({
      id: 'ask',
      projectId: 'p',
      sessionId: 'neo',
      originMessageId: null,
      title: 'iOS card',
      request: 'Redo the iOS card',
      createdAt: 1,
    });
    const row = store.addTodo(
      't1',
      'ask',
      { title: 'Rows', doneWhen: 'Merged', check: null, instruction: 'Do', named: null },
      1
    );
    sessions.create(row.id, { verb: 'send', ref: { adapter: 'hyperneo', id: 'w1' } });
    sessions.recordRef(row.id, { adapter: 'hyperneo', id: 'w1' });
    store.claimStart(row, 2);
    expect(store.listMatters('p', 10).map((item) => item.id)).toEqual(['ask']);
    expect(store.listMatters('other', 10)).toEqual([]);
    expect([
      store.countMatters('p'),
      store.countMatters('other'),
      store.countMatters(undefined),
    ]).toEqual([1, 0, 1]);
    const [entry] = projectNeoMatterEntries([opened], facts(store, sessions, [opened]), []);
    expect(entry).toMatchObject({
      state: 'doing',
      todos: [
        {
          id: 't1',
          status: 'In progress',
          statusCodes: [{ code: 'todo.doing', params: {} }],
          link: '/session/w1',
          remoteLink: null,
        },
      ],
      questions: [],
    });
  });

  test('a removal card carries codes for its text and its options', () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    const opened = store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Ship',
      request: 'Ship it',
      createdAt: 1,
    });
    const draft = { doneWhen: 'Merged', check: null, instruction: 'Do', named: null };
    store.addTodo('gone', 'ask', { ...draft, title: 'Build' }, 1);
    store.addTodo('next', 'ask', { ...draft, title: 'Deploy' }, 1);
    store.addTodo('last', 'ask', { ...draft, title: 'Announce' }, 1);
    store.updateTodo(store.getTodo('gone')!, { state: 'removed', reason: 'Not needed' }, 2);
    const card = (id: string, todos: string[], text: string) =>
      store.askQuestion(
        id,
        'ask',
        {
          text,
          kind: 'choice',
          options: ['Continue', 'Remove these'],
          multiple: false,
          noLabel: null,
          yesLabel: null,
          todos,
          cause: 'removed_prerequisite',
        },
        2
      );
    card(
      'r1',
      ['next', 'gone'],
      '"Build" was removed. Continue "Deploy" without it, or remove this step too?'
    );
    card(
      'r2',
      ['next', 'last', 'gone'],
      '"Build" was removed. Continue "Deploy", "Announce" without it, or remove these steps too?'
    );
    const [entry] = projectNeoMatterEntries([opened], facts(store, sessions, [opened]), []);
    const optionCodes = [
      { code: 'question.removedContinue', params: {} },
      { code: 'question.removedRemove', params: {} },
    ];
    expect(entry.questions).toMatchObject([
      {
        id: 'r1',
        optionLabels: ['1', '2'],
        textCodes: [
          { code: 'question.removedOneOne', params: { removed: '"Build"', steps: '"Deploy"' } },
        ],
        optionCodes,
      },
      {
        id: 'r2',
        textCodes: [
          {
            code: 'question.removedOneMany',
            params: { removed: '"Build"', steps: '"Deploy", "Announce"' },
          },
        ],
        optionCodes,
      },
    ]);
    store.updateTodo(store.getTodo('next')!, { title: 'Release' }, 3);
    const [renamed] = projectNeoMatterEntries([opened], facts(store, sessions, [opened]), []);
    expect(renamed.questions[0]).not.toHaveProperty('textCodes');
    expect(renamed.questions[0]).toMatchObject({ optionCodes });
  });
});

describe('projectNeoMatterEntries todo order and done todos', () => {
  function seed(states: NeoTodo['state'][]) {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    const opened = store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Sidebar',
      request: 'Sort the sidebar',
      createdAt: 1,
    });
    const draft = { doneWhen: 'Merged', check: null, instruction: null, named: null };
    states.forEach((state, index) => {
      const row = store.addTodo(`t${index}`, 'ask', { ...draft, title: `T${index}` }, 1);
      if (state !== 'todo')
        store.updateTodo(
          row,
          { state, ...(state === 'blocked' ? { blockedReason: 'Stuck' } : {}) },
          2
        );
    });
    return { store, sessions, opened };
  }

  test('lists blocked, doing, not started, done, then removed, and counts done todos', () => {
    const { store, sessions, opened } = seed([
      'done',
      'todo',
      'removed',
      'doing',
      'blocked',
      'done',
    ]);
    const [entry] = projectNeoMatterEntries([opened], facts(store, sessions, [opened]), []);
    expect(entry.todos.map((todo) => todo.id)).toEqual(['t4', 't3', 't1', 't0', 't5', 't2']);
    expect(entry.doneCount).toBe(2);
    expect(entry.state).toBe('doing');
  });

  test('up to twenty done todos stay on the snapshot card while clients learn to page them', () => {
    const twenty = seed(['doing', ...Array.from({ length: 20 }, () => 'done' as const)]);
    const kept = neoSnapshotMatterEntries(
      projectNeoMatterEntries(
        [twenty.opened],
        facts(twenty.store, twenty.sessions, [twenty.opened]),
        []
      ),
      20
    );
    expect(kept.todoAsks[0].todos).toHaveLength(21);
    expect(kept.todoAsks[0].doneCount).toBe(20);
  });

  test('more than twenty done todos leave the snapshot card, keep their pack rows, and stay for restart', () => {
    const { store, sessions, opened } = seed([
      'doing',
      ...Array.from({ length: 21 }, () => 'done' as const),
    ]);
    const entries = projectNeoMatterEntries([opened], facts(store, sessions, [opened]), []);
    expect(entries[0].todos).toHaveLength(22);
    const shown = neoSnapshotMatterEntries(entries, 20);
    expect(shown.todoAsks[0].todos.map((todo) => todo.id)).toEqual(['t0']);
    expect(shown.todoAsks[0].doneCount).toBe(21);
    expect(shown.todoAsks[0].state).toBe('doing');
    expect(shown.pinned).toHaveLength(22);
    store.settleMatter(opened, 'done', 'Shipped', 3);
    const settledAsks = [store.getMatter('ask')!];
    const settled = projectNeoMatterEntries(settledAsks, facts(store, sessions, settledAsks), []);
    expect(neoSnapshotMatterEntries(settled).pinned).toEqual([]);
  });

  test('the snapshot summary keeps only the request marker and the computer switch', () => {
    const { store, sessions, opened } = seed(['todo']);
    const draft = { doneWhen: 'Answered', check: null, instruction: null };
    store.addTodo('req', 'ask', { ...draft, title: 'Q', named: { requestFrom: 'worker-1' } }, 1);
    store.addTodo('repo', 'ask', { ...draft, title: 'R', named: { repository: 'o/r' } }, 1);
    store.addTodo('flag', 'ask', { ...draft, title: 'F', named: { requestFrom: true } }, 1);
    store.addTodo('obj', 'ask', { ...draft, title: 'O', named: { requestFrom: { id: 'x' } } }, 1);
    store.addTodo('pc', 'ask', { ...draft, title: 'P', named: null }, 1);
    store.addTodo('off', 'ask', { ...draft, title: 'N', named: null }, 1);
    store.addTodo('both', 'ask', { ...draft, title: 'B', named: { requestFrom: 'worker-2' } }, 1);
    for (const [id, named] of [
      ['pc', { desktopControl: true }],
      ['off', { desktopControl: false }],
      ['both', { requestFrom: 'worker-2', desktopControl: true }],
    ] as const)
      store.updateTodo(store.getTodo(id)!, { named }, 2);
    const [entry] = projectNeoMatterEntries([opened], facts(store, sessions, [opened]), []);
    const named = Object.fromEntries(
      summarizeNeoMatterEntry(entry).todos.map((todo) => [todo.id, todo.named])
    );
    expect(named).toEqual({
      t0: null,
      req: { requestFrom: 'worker-1' },
      repo: null,
      flag: null,
      obj: null,
      pc: { desktopControl: true },
      off: { desktopControl: false },
      both: { requestFrom: 'worker-2', desktopControl: true },
    });
  });

  test('neo.matter.read returns an exact card and refuses missing or denied reads', async () => {
    const { store } = seed(['doing', 'done']);
    let allowed = true;
    const [op] = createNeoMatterReadOperations(
      store,
      () => [],
      (caller) => (allowed ? { value: caller } : { reason: { ok: false, reason: 'denied' } }),
      async (todos) => [...todos]
    );
    type Read = { ok: true; entry: { todos: NeoTodo[] } } | { ok: false; reason: string };
    const read = (matterId: string) =>
      op.execute(op.inputSchema.parse({ matterId }), { source: 'rpc' });
    const result = (await read('ask')) as Read;
    expect(result).toMatchObject({ ok: true, entry: { matter: { id: 'ask' }, doneCount: 1 } });
    if (!result.ok) throw new Error(result.reason);
    expect(result.entry.todos.map((todo) => [todo.id, todo.state])).toEqual([
      ['t0', 'doing'],
      ['t1', 'done'],
    ]);
    expect(await read('missing')).toEqual({ ok: false, reason: 'not_found: no such ask.' });
    allowed = false;
    expect(await read('ask')).toEqual({ ok: false, reason: 'denied' });
  });

  test('neo.matter.read gives an agent one line per todo and neo.todo.read gives one todo in full', async () => {
    const { store, sessions } = seed(['doing', 'todo']);
    sessions.create('t0', {
      verb: 'start',
      adapter: 'hyperneo',
      model: 'requested',
      effort: 'high',
    });
    sessions.recordRef('t0', { adapter: 'hyperneo', id: 'recorded-worker' }, 2, undefined, {
      model: 'observed',
      effort: 'medium',
    });
    store.updateTodo(
      store.getTodo('t0')!,
      { instruction: 'Build the parser', report: 'Opened the pull request' },
      2
    );
    const admit = (caller: OperationCaller) => ({ value: caller });
    const project = async <T extends NeoTodo>(todos: readonly T[]) => [...todos];
    const mcp = { source: 'mcp' as const, sessionId: 'neo', role: 'neo' as const };
    const [askRead] = createNeoMatterReadOperations(store, () => [], admit, project);
    type Read = { ok: true; entry: { todos: object[] } } | { ok: false; reason: string };
    const agent = (await askRead.execute(
      askRead.inputSchema.parse({ matterId: 'ask' }),
      mcp
    )) as Read;
    expect(agent).toMatchObject({ ok: true, entry: { matter: { id: 'ask' } } });
    expect(agent.ok && agent.entry.todos).toEqual([
      { id: 't0', title: 'T0', state: 'doing' },
      { id: 't1', title: 'T1', state: 'todo' },
    ]);
    const human = (await askRead.execute(askRead.inputSchema.parse({ matterId: 'ask' }), {
      source: 'rpc',
    })) as Read;
    expect(human.ok && human.entry.todos[0]).toMatchObject({ instruction: 'Build the parser' });
    const todoRead = createNeoTodoReadOperation(store, sessions, admit, project);
    expect(await todoRead.execute(todoRead.inputSchema.parse({ todoId: 't0' }), mcp)).toMatchObject(
      {
        ok: true,
        startConfiguration: {
          requestedModel: 'requested',
          requestedEffort: 'high',
          actualModel: 'observed',
          actualEffort: 'medium',
        },
        todo: {
          id: 't0',
          state: 'doing',
          instruction: 'Build the parser',
          report: 'Opened the pull request',
          check: null,
        },
      }
    );
    expect(await todoRead.execute(todoRead.inputSchema.parse({ todoId: 'missing' }), mcp)).toEqual({
      ok: false,
      reason: 'not_found: no such todo.',
    });
  });

  test('neo.matter.doneTodos pages the done todos in list order', async () => {
    const { store, sessions } = seed(['done', 'done', 'doing', 'done', 'done']);
    let projections = 0;
    let projectionError: Error | undefined;
    const [op] = createNeoDoneTodosOperations(
      store,
      sessions,
      () => [],
      (caller) => ({ value: caller }),
      async (todos) => {
        projections++;
        if (projectionError) throw projectionError;
        return todos.map((entry) => ({ ...entry, title: `Projected ${entry.title}` }));
      }
    );
    type Page =
      | { ok: true; todos: NeoTodoEntry[]; doneCount: number; nextOffset: number | null }
      | { ok: false; reason: string };
    const read = async (input: unknown) =>
      (await op.execute(op.inputSchema.parse(input), {
        source: 'mcp',
        sessionId: 'neo',
        role: 'neo',
      })) as Page;
    const first = await read({ matterId: 'ask', limit: 3 });
    expect(first).toMatchObject({ ok: true, doneCount: 4, nextOffset: 3 });
    expect(first.ok && first.todos.every((todo) => todo.title.startsWith('Projected '))).toBe(true);
    expect(first.ok && first.todos.map((todo) => [todo.id, todo.status])).toEqual([
      ['t0', 'Done'],
      ['t1', 'Done'],
      ['t3', 'Done'],
    ]);
    const second = await read({ matterId: 'ask', offset: 3, limit: 3 });
    expect(second).toMatchObject({ ok: true, doneCount: 4, nextOffset: null });
    expect(second.ok && second.todos.map((todo) => todo.id)).toEqual(['t4']);
    expect(await read({ matterId: 'missing' })).toEqual({
      ok: false,
      reason: 'not_found: no such ask.',
    });
    expect(projections).toBe(2);
    projectionError = new Error('projection failed');
    await expect(read({ matterId: 'ask' })).rejects.toBe(projectionError);
  });
});

describe('neoSafeSessionLink', () => {
  test('keeps app and same-origin links and refuses scripts and other hosts', () => {
    expect(neoSafeSessionLink('/session/w', false)).toBe('/session/w');
    expect(neoSafeSessionLink('codex://threads/1', false)).toBe('codex://threads/1');
    expect(neoSafeSessionLink('https://imac/session/w', true)).toBe('https://imac/session/w');
    for (const link of ['javascript:alert(1)', '//evil.com/x', '/a\\b', 'https://imac/x'])
      expect(neoSafeSessionLink(link, false)).toBeNull();
    expect(neoSafeSessionLink('/session/w', true)).toBeNull();
  });
});

describe('NeoTodoSessionRepository.readLinks', () => {
  test('never offers a local session path for a session on another daemon', () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    store.openMatter({
      id: 'a',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'a',
      request: 'a',
      createdAt: 1,
    });
    store.addTodo(
      't',
      'a',
      { title: 't', doneWhen: 'd', check: null, instruction: 'i', named: null },
      1
    );
    sessions.create('t', { verb: 'send', ref: { adapter: 'hyperneo', id: 'w', daemon: 'imac' } });
    sessions.recordRef('t', { adapter: 'hyperneo', id: 'w', daemon: 'imac' }, 1, '/session/w');
    expect(sessions.readLinks('t')).toMatchObject({ link: null, remoteLink: null });
    sessions.recordLive('t', 'running', undefined, 'https://imac/session/w');
    expect(sessions.readLinks('t')).toMatchObject({
      link: 'https://imac/session/w',
      remoteLink: 'https://imac/session/w',
    });
  });

  test('keeps the local Claude Desktop link while withholding its saved bridge', () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    store.openMatter({
      id: 'a',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'a',
      request: 'a',
      createdAt: 1,
    });
    store.addTodo(
      't',
      'a',
      { title: 't', doneWhen: 'd', check: null, instruction: 'i', named: null },
      1
    );
    const ref = { adapter: 'claude-desktop', id: 'local_1' };
    sessions.create('t', { verb: 'send', ref });
    sessions.recordRef('t', ref, 1, 'claude://resume?session=local_1');
    expect(sessions.readLinks('t')).toMatchObject({
      link: 'claude://resume?session=local_1',
      remoteLink: null,
    });
    sessions.recordLive(
      't',
      'running',
      'claude://resume?session=local_1',
      'https://claude.ai/code/session_01abc'
    );
    expect(sessions.readLinks('t')).toMatchObject({
      link: 'claude://resume?session=local_1',
      remoteLink: null,
    });
    sessions.recordLive('t', 'running', undefined, 'claude://other');
    expect(sessions.readLinks('t').remoteLink).toBeNull();
  });
});

describe('neoWorkCounts', () => {
  test('an ask whose only card is held does not need the human', () => {
    const waiting = {
      id: 't',
      askId: 'a',
      state: 'blocked',
      blockedBy: 'waiting',
      startedAt: null,
    } as const;
    const card = { askId: 'a', state: 'open' as const, todos: ['t'] };
    expect(neoWorkCounts([waiting], [card], [])).toEqual({ needsYou: 1, neoUnhandled: 0 });
    const held = { ...card, heldAt: 5 };
    expect(neoWorkCounts([waiting], [held], [])).toEqual({
      needsYou: 0,
      neoUnhandled: 0,
    });
  });

  test('counts a todo waiting on a cancelled prerequisite once', () => {
    const stalled = {
      id: 'both',
      askId: 'a',
      state: 'blocked',
      blockedBy: 'stalled',
      startedAt: 5,
    } as const;
    expect(neoWorkCounts([stalled], [], [{ id: 'both' }, { id: 'waiting' }])).toEqual({
      needsYou: 0,
      neoUnhandled: 2,
    });
  });

  test('counts open asks by who holds them, across projects and past the list limit', () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    const draft = { doneWhen: 'Merged', check: null, instruction: 'Do', named: null };
    const ask = (
      id: string,
      blockedBy: NeoTodo['blockedBy'],
      cards: number,
      cardTodo: string | null = null,
      text = 'Which one?'
    ) => {
      store.openMatter({
        id,
        projectId: null,
        sessionId: 'neo',
        originMessageId: null,
        title: id,
        request: id,
        createdAt: 1,
      });
      const row = store.addTodo(`${id}-t`, id, { ...draft, title: id }, 1);
      if (blockedBy) store.updateTodo(row, { state: 'blocked', blockedBy }, 2);
      for (let card = 0; card < cards; card += 1)
        store.askQuestion(
          `${id}-q${card}`,
          id,
          {
            text,
            kind: 'reply',
            options: null,
            multiple: false,
            noLabel: null,
            yesLabel: null,
            todoId: cardTodo,
          },
          2
        );
    };
    ask('two-cards', null, 2);
    ask('carded', null, 1, 'carded-t');
    ask('needs-neo', null, 0);
    ask('stalled', 'stalled', 0);
    ask('environment', 'environment', 0);
    ask('stalled-carded', 'stalled', 1, 'stalled-carded-t', `T${NEO_TODO_STALLED_CARD_TAIL}`);
    ask('held', 'held', 0);
    ask('check', 'check', 0);
    ask('running', null, 0);
    ask('settled', null, 1);
    store.addTodo('other-todo', 'carded', { ...draft, title: 'Other' }, 1);
    store.updateTodo(store.getTodo('other-todo')!, { state: 'doing' }, 2);
    store.settleMatter(store.getMatter('settled')!, 'dropped', 'Not needed', 3);
    const { openWork } = store.snapshot(undefined, 1, true);
    expect(neoWorkCounts(openWork.todos, openWork.questions, openWork.awaitingNeo)).toEqual({
      needsYou: 3,
      neoUnhandled: 2,
    });
    const scoped = store.snapshot('another-project', 1, true).openWork;
    expect(neoWorkCounts(scoped.todos, scoped.questions, scoped.awaitingNeo)).toEqual({
      needsYou: 3,
      neoUnhandled: 2,
    });
  });
});

describe('worker labels', () => {
  test.each([
    ['codex-desktop', 'Codex'],
    ['claude-code', 'Claude'],
    ['claude-desktop', 'Claude'],
    ['copilot-cli', 'Copilot'],
    ['copilot', 'Copilot'],
    ['opencode', 'OpenCode'],
    ['hyperneo', 'HyperNeo'],
    ['space', 'Space'],
    ['future-adapter', 'future-adapter'],
    ['__proto__', '__proto__'],
  ])('%s uses its adapter, irrespective of the name', (adapter, engine) => {
    expect(workerIdentity({ adapter, id: 'stable' }, 'Claude something')).toEqual({
      adapter,
      id: 'stable',
      name: 'Claude something',
      label: `${engine} · Claude something`,
    });
    expect(workerIdentity({ adapter, id: 'stable' }, null).label).toBe(`${engine} · stable`);
  });
});
