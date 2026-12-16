import { codexSetupQuestion } from '../../../../src/lib/drivers/codex-setup-question.ts';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { MessageHub } from '@hyperneo/shared';
import type { NeoSnapshot } from '@hyperneo/shared/types/neo-snapshot';
import { createNeoService } from '../../helpers/neo-service.ts';
import { createNeoOperations } from '../../helpers/neo-service.ts';
import {
  InternalEventBus,
  type DaemonInternalEventMap,
} from '../../../../src/lib/internal-event-bus.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { z } from 'zod';
import {
  createOperationRegistry,
  defineOperation,
} from '../../../../src/lib/operations/registry.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';
import {
  observeNeoSnapshotQueries,
  seedNeoSnapshotFixture,
} from '../../../helpers/neo-snapshot-fixture.ts';

let db: Awaited<ReturnType<typeof createTestDb>>;
let service: ReturnType<typeof createNeoService>;
let registry: ReturnType<typeof createOperationRegistry>;
let observer: ReturnType<typeof observeNeoSnapshotQueries>;
const caller = { source: 'rpc' as const, principal: 'local' as const };

beforeEach(async () => {
  db = await createTestDb();
  seedNeoSnapshotFixture(db.getDatabase());
  service = createNeoService(
    db,
    { getOperationRegistry: () => registry } as unknown as SessionManager,
    { event: mock(() => {}) } as unknown as MessageHub,
    new InternalEventBus<DaemonInternalEventMap>()
  );
  registry = createOperationRegistry(createNeoOperations(service));
  observer = observeNeoSnapshotQueries(db.getDatabase());
});
afterEach(() => {
  observer.restore();
  service.dispose();
  db.close();
});
const snapshot = (input: unknown = {}) => invokeOperation(registry, 'neo.snapshot', input, caller);

test('a standalone system card carries its codes for the human language', async () => {
  await codexSetupQuestion(service.todos, async () => 'neo:standalone-owner').open('codex-card');
  const view = read(await snapshot({ projectId: 'synthetic-project' }));
  expect(view.standaloneQuestions?.find((question) => question.id === 'codex-card')).toMatchObject({
    textCodes: [{ code: 'question.codexSetup', params: {} }],
    optionCodes: [
      { code: 'question.codexSetupApprove', params: {} },
      { code: 'question.codexSetupKeep', params: {} },
    ],
  });
});

test('a standalone card appears in project snapshots and counts until held', async () => {
  const input = { projectId: 'synthetic-project' };
  const before = read(await snapshot(input));
  const questionId = 'standalone';
  const sessionId = 'neo:standalone-owner';
  const text = 'Keep this preference?';
  db.getDatabase()
    .prepare(`INSERT INTO neo_questions (id, session_id, text, kind, created_at)
      VALUES (?, ?, ?, 'yesno', 1)`)
    .run(questionId, sessionId, text);
  const pending = read(await snapshot(input));
  expect(pending.standaloneQuestions).toMatchObject([{ id: questionId, sessionId, text }]);
  expect(pending.humanQueue?.items).toContainEqual({ step: 'you', questionId, text, todos: [] });
  expect(pending.needsYou).toBe((before.needsYou ?? 0) + 1);
  expect(
    await invokeOperation(
      registry,
      'neo.question.hold',
      { questionId, held: true, requestId: crypto.randomUUID() },
      caller
    )
  ).toMatchObject({ kind: 'completed', value: { ok: true } });
  const held = read(await snapshot(input));
  expect(held.humanQueue?.items).toContainEqual({ step: 'held', questionId, text, todos: [] });
  expect(held.needsYou).toBe(before.needsYou);
});

test('paired relays can open summarized cards without gaining mutation access', async () => {
  const relay = { ...caller, device: { deviceId: 'relay', kind: 'relay' as const } };
  const detail = await invokeOperation(registry, 'neo.matter.read', { matterId: 'ask-18' }, relay);
  expect(detail.kind).toBe('completed');
  if (detail.kind !== 'completed') throw new Error(detail.message);
  expect(
    (detail.value as { entry: { todos: { instruction: string }[] } }).entry.todos[0].instruction
  ).toBe('x'.repeat(1155));
  expect(
    await invokeOperation(
      registry,
      'neo.matter.settle',
      { matterId: 'ask-18', status: 'done', outcome: 'Not authorized' },
      relay
    )
  ).toMatchObject({ kind: 'failed', code: 'forbidden' });
});
test('Work snapshots carry complete open questions without per-card reads', async () => {
  const opened = service.todos.askQuestion(
    'first-paint-question',
    'ask-18',
    {
      text: 'Choose **the full option**\nwith context',
      kind: 'choice',
      options: ['Keep the current version', 'Use the proposed version'],
      multiple: true,
      noLabel: null,
      yesLabel: null,
      document: 'Full immutable proposal\n'.repeat(20),
      replyTo: ['2a21f6c6-5a67-4716-8fcf-fd791da89f0b'],
      confirm: { path: '/synthetic/proposal.md', sha256: 'a'.repeat(64) },
    },
    1000
  );
  db.getDatabase()
    .prepare(
      "UPDATE neo_questions SET state='retired', retired_reason='Superseded' WHERE id='question-0'"
    )
    .run();
  const value = read(await snapshot());
  const entry = value.todoAsks.find((entry) => entry.ask.id === 'ask-18')!;
  expect(entry.questions).toEqual([{ ...opened, discardAction: true, optionLabels: ['1', '2'] }]);
  expect(entry.summary).toMatchObject({ questionCount: 3, openQuestionCount: 1 });
  expect(value.todoAsks.flatMap((entry) => entry.questions)).toHaveLength(1);
  expect(entry.todos.every((todo) => todo.instruction === null && todo.report === null)).toBe(true);
});
test.each([0, 1999, 2000, 2001, 2_000_000])(
  'Work snapshots bound a %i-character document preview while ask.read retains the original',
  async (length) => {
    const document = 'd'.repeat(length);
    const opened = service.todos.askQuestion(
      'preview-question',
      'ask-18',
      {
        text: 'Complete question text\n'.repeat(300),
        kind: 'yesno',
        options: null,
        multiple: false,
        noLabel: 'Keep current',
        yesLabel: 'Apply proposal',
        document,
        confirm: { path: '/synthetic/proposal.md', sha256: 'a'.repeat(64) },
      },
      1000
    );
    const entry = read(await snapshot()).todoAsks.find((entry) => entry.ask.id === 'ask-18')!;
    expect(entry.questions).toEqual([
      {
        ...opened,
        discardAction: true,
        document:
          length > 2000 ? `${document.slice(0, 2000)}\n\n[Document preview truncated]` : document,
      },
    ]);
    const detail = await invokeOperation(
      registry,
      'neo.matter.read',
      { matterId: 'ask-18' },
      caller
    );
    if (detail.kind !== 'completed') throw new Error(detail.message);
    expect((detail.value as { entry: { questions: unknown[] } }).entry.questions).toContainEqual(
      expect.objectContaining({ id: opened.id, matterId: opened.askId, text: opened.text })
    );
    expect(service.todos.getQuestion(opened.id)).toEqual(opened);
  }
);
test('Work cards defer full todo bodies until the card is opened', async () => {
  const value = read(await snapshot());
  const todo = value.todoAsks
    .flatMap((entry) => entry.todos)
    .find((item) => item.id === 'todo-230')!;
  expect(todo.instruction).toBeNull();
  expect(todo.report).toBeNull();
  const detail = await invokeOperation(registry, 'neo.matter.read', { todoId: todo.id }, caller);
  expect(detail.kind).toBe('completed');
  if (detail.kind !== 'completed') throw new Error(detail.message);
  expect(
    (
      detail.value as { entry: { todos: (typeof value.todoAsks)[number]['todos'] } }
    ).entry.todos.find((item) => item.id === todo.id)?.instruction
  ).toBe('x'.repeat(1155));
});
test.each([20, 21])(
  'summary counts include all %i completed todos across the paging cutoff',
  async (count) => {
    const before = read(await snapshot()).todoAsks.find((entry) => entry.ask.id === 'ask-18')!;
    for (let index = 0; index < count; index++) {
      const todo = service.todos.addTodo(
        `count-done-${index}`,
        'ask-18',
        {
          title: `Completed ${index}`,
          doneWhen: 'Done',
          instruction: null,
          check: null,
          named: null,
        },
        1
      );
      service.todos.updateTodo(todo, { state: 'done' }, 2);
    }
    const entry = read(await snapshot()).todoAsks.find((entry) => entry.ask.id === 'ask-18')!;
    expect(entry.doneCount).toBe(count);
    expect(entry.summary?.todoCount).toBe(before.summary!.todoCount + count);
    expect(entry.todos.filter((todo) => todo.state === 'done')).toHaveLength(count === 20 ? 20 : 0);
  }
);
function read(outcome: Awaited<ReturnType<typeof snapshot>>): NeoSnapshot {
  expect(outcome.kind).toBe('completed');
  if (outcome.kind !== 'completed') throw new Error(outcome.message);
  return outcome.value as NeoSnapshot & { todoAsks: NonNullable<NeoSnapshot['todoAsks']> };
}

const childTables = () =>
  observer.queries
    .filter((query) => query.child)
    .map((query) => query.sql.match(/from (neo_\w+) where (?:matter_id|todo_id)/)?.[1])
    .sort();

const childTablesPerBuild = [
  'neo_questions',
  'neo_questions',
  'neo_questions',
  'neo_todo_sessions',
  'neo_todo_sessions',
  'neo_todos',
  'neo_todos',
];

test('a 231-todo snapshot batches its rows, step owners and standalone cards', async () => {
  const value = read(await snapshot());
  const todos = value.todoAsks.flatMap((entry) => entry.todos);
  expect(value.todoAsks).toHaveLength(60);
  expect(todos).toHaveLength(231);
  expect(value.todoAsks.flatMap((entry) => entry.questions)).toHaveLength(0);
  expect(todos.find((todo) => todo.id === 'todo-230')).toMatchObject({
    title: 'Synthetic todo 230',
    link: '/session/synthetic-230',
    instruction: null,
  });
  expect(childTables()).toEqual(childTablesPerBuild);
});

test('the snapshot makes the same number of reads however many cards are open', async () => {
  const readsWith = async (cards: number) => {
    for (let i = 0; i < cards; i++)
      service.todos.askQuestion(
        `open-card-${cards}-${i}`,
        `ask-${18 - i}`,
        {
          text: 'Synthetic open card?',
          kind: 'reply',
          options: null,
          multiple: false,
          noLabel: null,
          yesLabel: null,
          document: null,
          todoId: `todo-${i}`,
        },
        2000
      );
    observer.reset();
    const value = read(await snapshot());
    return {
      reads: observer.queries.length,
      cards: value.humanQueue?.items.filter((item) => 'questionId' in item).length,
    };
  };
  await readsWith(0);
  const one = await readsWith(1);
  const many = await readsWith(19);
  expect([one.cards, many.cards]).toEqual([1, 20]);
  expect(many.reads).toBe(one.reads);
});

test('the snapshot makes the same number of reads however many approved todos await Neo', async () => {
  const sql = db.getDatabase();
  const readsWith = async (awaiting: number) => {
    sql.exec("UPDATE neo_todos SET state = 'done', approved_at = 1");
    sql
      .prepare("UPDATE neo_todos SET state = 'todo' WHERE id IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(Array.from({ length: awaiting }, (_, i) => `todo-${i}`)));
    observer.reset();
    const value = read(await snapshot());
    return {
      reads: observer.queries.length,
      packReads: observer.queries.filter((query) =>
        query.sql.includes('from pack_coding_todo_prs where todo_id in')
      ).length,
      neo: value.humanQueue?.items.filter((item) => 'owner' in item && item.owner === 'neo').length,
    };
  };
  await readsWith(0);
  const one = await readsWith(1);
  const many = await readsWith(19);
  expect([one.neo, many.neo]).toEqual([1, 19]);
  expect([one.packReads, many.packReads]).toEqual([1, 1]);
  expect(many.reads).toBe(one.reads);
});

test('overlapping snapshots build once and the next read sees later edits', async () => {
  const values = (await Promise.all(Array.from({ length: 8 }, () => snapshot()))).map(read);
  expect(
    values.every((value) => value.todoAsks.flatMap((entry) => entry.todos).length === 231)
  ).toBe(true);
  expect(values.every((value) => JSON.stringify(value) === JSON.stringify(values[0]))).toBe(true);
  expect(observer.queries.filter((query) => query.build)).toHaveLength(1);
  expect(childTables()).toEqual(childTablesPerBuild);
  db.getDatabase()
    .prepare("UPDATE neo_todos SET title='Changed after burst' WHERE id='todo-230'")
    .run();
  observer.reset();
  const next = read(await snapshot());
  expect(
    next.todoAsks.flatMap((entry) => entry.todos).find((todo) => todo.id === 'todo-230')?.title
  ).toBe('Changed after burst');
  expect(observer.queries.filter((query) => query.build)).toHaveLength(1);
});

test('different scopes stay distinct and revision responses remain per request', async () => {
  for (const id of ['a', 'b'])
    service.repo.saveProject({ id, title: id, summary: '', context: id }, 0);
  const sql = db.getDatabase();
  sql.prepare("UPDATE neo_matters SET project_id='a' WHERE id='ask-18'").run();
  sql.prepare("UPDATE neo_matters SET project_id='b' WHERE id='ask-17'").run();
  const [a, b, all] = (
    await Promise.all([snapshot({ projectId: 'a' }), snapshot({ projectId: 'b' }), snapshot()])
  ).map(read);
  expect(a.todoAsks.map((entry) => entry.ask.id)).toEqual(['ask-18']);
  expect(b.todoAsks.map((entry) => entry.ask.id)).toEqual(['ask-17']);
  expect(all.todoAsks).toHaveLength(60);
  expect(childTables()).toHaveLength(3 * childTablesPerBuild.length);
  observer.reset();
  const [same, full] = await Promise.all([snapshot({ sinceRev: all.rev }), snapshot()]);
  expect(same).toMatchObject({ kind: 'completed', value: { unchanged: true, rev: all.rev } });
  expect(read(full).todoAsks).toHaveLength(60);
  expect(observer.queries.filter((query) => query.build)).toHaveLength(1);
});

test('a failed shared build reports failure and a later request can recover', async () => {
  const sql = db.getDatabase(),
    original = sql.prepare;
  let attempts = 0;
  sql.prepare = ((...args: Parameters<typeof original>) => {
    if (args[0].includes('FROM neo_matters WHERE (?1')) {
      attempts++;
      throw new Error('Synthetic snapshot read failure');
    }
    return original.apply(sql, args);
  }) as typeof original;
  try {
    const outcomes = await Promise.all(Array.from({ length: 4 }, () => snapshot()));
    expect(
      outcomes.every(
        (outcome) =>
          outcome.kind === 'failed' && outcome.message.includes('Synthetic snapshot read failure')
      )
    ).toBe(true);
    expect(attempts).toBe(1);
  } finally {
    sql.prepare = original;
  }
  expect(read(await snapshot()).todoAsks).toHaveLength(60);
});

test('RPC sharing does not mix the MCP view or bypass caller admission', async () => {
  const root = 'neo:synthetic';
  await db.createSession(createTestSession(root));
  service.repo.reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  service.repo.saveProject(
    { id: 'private', title: 'Synthetic', summary: '', context: 'RPC context' },
    0
  );
  const [rpc, mcp, refused] = await Promise.all([
    snapshot(),
    invokeOperation(registry, 'neo.snapshot', {}, { source: 'mcp', role: 'neo', sessionId: root }),
    invokeOperation(
      registry,
      'neo.snapshot',
      {},
      { source: 'mcp', role: 'worker', sessionId: 'not-root' }
    ),
  ]);
  expect(read(rpc).projects[0].context).toBe('RPC context');
  expect(read(mcp).projects[0].context).toBe('');
  expect('sessionMessages' in read(rpc)).toBe(false);
  expect('sessionMessages' in read(mcp)).toBe(false);
  expect(refused).toMatchObject({ kind: 'completed', value: { ok: false } });
});

test('batched reads retain scope, row order and missing-link behavior', async () => {
  expect(service.todos.listTodosForMatters(['ask-18']).map((todo) => todo.id)).toEqual([
    'todo-0',
    'todo-50',
    'todo-100',
    'todo-150',
    'todo-200',
  ]);
  expect(service.todos.listQuestionsForMatters(['ask-18']).map((question) => question.id)).toEqual([
    'question-0',
    'question-50',
  ]);
  expect(service.todos.listTodosForMatters([])).toEqual([]);
  expect(service.todos.listQuestionsForMatters(['missing'])).toEqual([]);
  expect([...service.todoSessions.readLinksForTodos(['todo-0', 'missing'])]).toEqual([
    ['todo-0', { link: '/session/synthetic-0', remoteLink: null, worker: null }],
  ]);
  service.todos.addTodo(
    'without-session',
    'ask-18',
    {
      title: 'No session',
      doneWhen: 'Synthetic completion',
      check: null,
      named: null,
      instruction: null,
    },
    10000
  );
  expect(
    read(await snapshot())
      .todoAsks.flatMap((entry) => entry.todos)
      .find((todo) => todo.id === 'without-session')
  ).toMatchObject({ link: null, remoteLink: null });
});

test.each([3, 4, 20, 21])(
  'RPC keeps up to twenty done todos while MCP keeps three without losing asks (%i done)',
  async (doneCount) => {
    const root = 'neo:done-threshold';
    await db.createSession(createTestSession(root));
    service.repo.reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
    service.repo.saveProject({ id: 'threshold', title: 'Synthetic', summary: '', context: '' }, 0);
    for (let i = 0; i < 10; i++) {
      const ask = service.todos.openMatter({
        id: `threshold-${i}`,
        projectId: 'threshold',
        sessionId: root,
        originMessageId: null,
        title: `Synthetic ask ${i}`,
        request: 'Synthetic request',
        createdAt: i,
      });
      for (let j = 0; j < doneCount; j++) {
        const todo = service.todos.addTodo(
          `threshold-${i}-${j}`,
          ask.id,
          {
            title: 'Synthetic todo',
            doneWhen: 'Synthetic completion',
            check: null,
            named: null,
            instruction: null,
          },
          i
        );
        service.todos.updateTodo(todo, { state: 'done', report: 'x'.repeat(500) }, i);
      }
      if (i === 0) service.todos.settleMatter(ask, 'done', 'Synthetic outcome', i);
    }
    const [rpc, mcp] = (
      await Promise.all([
        snapshot({ projectId: 'threshold' }),
        invokeOperation(
          registry,
          'neo.snapshot',
          { projectId: 'threshold' },
          { source: 'mcp', role: 'neo', sessionId: root }
        ),
      ])
    ).map(read);
    expect(mcp.todoAsks).toHaveLength(10);
    expect(mcp.todoAsks.every((entry) => entry.doneCount === doneCount)).toBe(true);
    expect(
      mcp.todoAsks.every((entry) => entry.todos.length === (doneCount <= 3 ? doneCount : 0))
    ).toBe(true);
    expect(mcp).not.toHaveProperty('trimmed');
    expect(mcp.omitted).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(mcp), 'utf8')).toBeLessThan(40_000);
    expect(rpc.todoAsks).toHaveLength(10);
    expect(rpc.todoAsks.every((entry) => entry.doneCount === doneCount)).toBe(true);
    expect(
      rpc.todoAsks.every((entry) => entry.todos.length === (doneCount <= 20 ? doneCount : 0))
    ).toBe(true);
  }
);

test('worker identity reads the synced record, including notices after rename, with no live read', async () => {
  const ref = { adapter: 'codex-desktop', id: 'thread-1' };
  let title = 'Claude something';
  let reads = 0;
  const status = defineOperation({
    name: 'work.status',
    inputSchema: z.object({ ref: z.unknown() }),
    resultSchema: z.unknown(),
    policy: { safetyClass: 'read' },
    execute: async () => {
      reads += 1;
      return { ok: false, reason: 'not_found' };
    },
  });
  const sync = () =>
    service.db
      .getDatabase()
      .prepare(
        `INSERT OR REPLACE INTO work_sessions (adapter, id, name, status, updated_at)
         VALUES (?, ?, ?, 'done', 0)`
      )
      .run(ref.adapter, ref.id, title);
  registry = createOperationRegistry([...createNeoOperations(service), status]);
  service.todoSessions.create('todo-230', { verb: 'send', ref });
  service.todoSessions.recordRef('todo-230', ref);
  service.sessionWatcher.sessionNotices = [
    { key: 'notice', ref, title: 'Creation-time cache', kind: 'needs_you', at: 1 },
  ];
  service.sessionWatcher.sessionNoticeGroups = [
    { id: 'group', at: 1, line: 'Historical line', notices: service.sessionNotices },
  ];
  sync();
  const first = read(await snapshot());
  const worker = { ...ref, name: title, label: 'Codex · Claude something' };
  expect(
    first.todoAsks.flatMap((entry) => entry.todos).find((todo) => todo.id === 'todo-230')
  ).toMatchObject({ worker });
  expect(first.sessionNotices?.[0]).toMatchObject({ worker, title });
  expect(first.sessionNoticeGroups?.[0].line).toContain('Codex · Claude something');
  title = 'fullstack-renamed';
  sync();
  const next = read(await snapshot({ sinceRev: first.rev }));
  expect(next).not.toHaveProperty('unchanged');
  expect(
    next.todoAsks.flatMap((entry) => entry.todos).find((todo) => todo.id === 'todo-230')
  ).toMatchObject({ worker: { ...ref, name: title, label: 'Codex · fullstack-renamed' } });
  expect(next.sessionNotices?.[0]).toMatchObject({ title });
  service.db.getDatabase().prepare('DELETE FROM work_sessions').run();
  const unsynced = read(await snapshot());
  const todo = unsynced.todoAsks
    .flatMap((entry) => entry.todos)
    .find((item) => item.id === 'todo-230');
  expect(todo?.worker?.name).toBe(todo?.title);
  expect(reads).toBe(0);
});
