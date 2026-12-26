import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { NeoAsk, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import { createNeoMatterRecordOperations } from '../../../../src/lib/neo/matter-record-operations.ts';
import {
  createNeoTodoOperations,
  type NeoTodoControls,
} from '../../../../src/lib/neo/todo-operations.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTodoCheckPacks, pendingTodoCheck } from '../../helpers/todo-check-packs.ts';
import { todoWork } from '../../helpers/todo-work.ts';

const session = 'neo-a';
const neo: OperationCaller = { source: 'mcp', sessionId: session, role: 'neo' };
const agent: OperationCaller = { source: 'mcp', sessionId: session, role: 'long_term_agent' };
const local: OperationCaller = { source: 'rpc', principal: 'local' };
const sink: OperationCaller = { source: 'internal', sessionId: session, role: 'neo' };
const HOUR = 60 * 60 * 1000;

type Receipt =
  | { ok: true; todo?: NeoTodo; ask?: NeoAsk; todos?: NeoTodo[]; records?: string[] }
  | { ok: false; reason: string };

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const controls = {
    resolveTarget: async (ref: unknown) => ({ value: ref }),
    advance: async () => {},
  } as unknown as NeoTodoControls;
  const inputs = new Map<string, NeoConversationAsk>();
  const packs = () => createTodoCheckPacks(db);
  const operations = [
    ...createNeoTodoOperations(store, sessions, controls, packs, () => null, undefined, {
      input: (_caller, id) => inputs.get(id) ?? null,
      publication: () => null,
    }),
    ...createNeoMatterRecordOperations(
      store,
      sessions,
      controls,
      () => null,
      (id) => id === session,
      () => [],
      packs,
      undefined,
      { gateway: gatewayFor(db), changed: () => {} }
    ),
  ];
  const call = async (name: string, input: unknown, caller: OperationCaller) => {
    const op = operations.find((entry) => entry.name === name)!;
    return (await op.execute(op.inputSchema.parse(input), caller)) as Receipt;
  };
  const draft = (patch: Record<string, unknown> = {}) => ({
    ...todoWork,
    goal: false,
    title: 'Fix the notes',
    instruction: 'Fix them.',
    check: pendingTodoCheck,
    plan: false,
    after: [],
    ...patch,
  });
  const matter = (id: string, patch: Partial<NeoAsk> = {}) =>
    store.openMatter({
      id,
      sessionId: session,
      projectId: null,
      topic: 'Release',
      originMessageId: `neo-track:${id}`,
      title: id,
      request: id,
      createdAt: 1,
      ...patch,
    });
  const step = (id: string, askId: string, finishedAgo?: number) => {
    const todo = store.addTodo(
      id,
      askId,
      { title: id, doneWhen: 'Finished', check: null, named: null, instruction: null },
      1
    );
    if (finishedAgo === undefined) return todo;
    const at = Date.now() - finishedAgo;
    return store.updateTodo(todo, { state: 'done', finishedAt: at }, at);
  };
  const approved = (title: string) => {
    const opened = matter(title, { originMessageId: null });
    db.prepare(
      `INSERT INTO neo_questions (id, session_id, text, kind, todos, state, answer, answered_by, created_at)
       VALUES (?, ?, ?, 'yesno', '[]', 'answered', '"yes"', 'button', 1)`
    ).run(`${title}-card`, session, title);
    db.prepare(
      `INSERT INTO neo_matter_proposals (question_id, title, request, matter_id) VALUES (?, ?, ?, ?)`
    ).run(`${title}-card`, title, title, title);
    return opened;
  };
  const human = () => {
    const id = crypto.randomUUID();
    inputs.set(id, {
      conversationId: 'conversation',
      requestId: id,
      askOrigin: { sessionId: session, messageId: id },
      content: 'Please fix the notes',
      sequence: 1,
      createdAt: new Date(0).toISOString(),
    });
    return id;
  };
  const counts = () =>
    db
      .prepare(
        'SELECT (SELECT COUNT(*) FROM neo_matters) AS matters, (SELECT COUNT(*) FROM neo_todos) AS todos'
      )
      .get() as { matters: number; todos: number };
  return {
    db,
    store,
    matter,
    step,
    approved,
    human,
    counts,
    add: (patch: Record<string, unknown>, caller = neo) =>
      call('neo.todo.add', draft(patch), caller),
    propose: (title: string, todos: Record<string, unknown>[], caller = neo) =>
      call(
        'neo.matter.propose',
        { title, request: title, sourcePlan: null, goal: false, todos: todos.map(draft) },
        caller
      ),
  };
}

let f: ReturnType<typeof setup>;
beforeEach(() => {
  f = setup();
});
afterEach(() => f.db.close());

const refusal = (result: Receipt) => (result.ok ? null : result.reason.split(':')[0]);

describe('neo.todo.add placement', () => {
  test('a follow-up of a live step joins its matter without an askId', async () => {
    f.matter('a');
    f.step('live', 'a');
    const added = await f.add({ after: ['live'] });
    expect(added.ok && added.todo).toMatchObject({ askId: 'a', dependsOn: ['live'] });
    expect(f.counts()).toEqual({ matters: 1, todos: 2 });
  });

  test('followers of an old step share one new matter until it settles', async () => {
    f.matter('a');
    f.step('old', 'a', 48 * HOUR);
    const first = await f.add({ after: ['old'] });
    if (!first.ok || !first.todo) throw new Error(JSON.stringify(first));
    const opened = f.store.getMatter(first.todo.askId)!;
    expect(opened).toMatchObject({
      title: 'Fix the notes',
      topic: 'Release',
      status: 'open',
      originMessageId: 'todo:old',
      request: 'Follows old (old).',
    });
    expect(first.todo.dependsOn).toEqual([]);
    expect(f.store.listQuestions(opened.id)).toEqual([]);
    const second = await f.add({ after: ['old'], title: 'Add the date' });
    expect(second.ok && second.todo?.askId).toBe(opened.id);
    f.store.settleMatter(opened, 'done', 'Fixed', Date.now());
    const before = f.counts();
    expect(refusal(await f.add({ after: ['old'], title: 'Too late' }))).toBe('follow_up_settled');
    expect(f.counts()).toEqual(before);
  });

  test('refuses a matter named for unrelated work, and work with no step or message', async () => {
    f.matter('a');
    f.step('old', 'a', 48 * HOUR);
    const before = f.counts();
    expect(refusal(await f.add({ askId: 'a' }))).toBe('not_in_matter');
    expect(refusal(await f.add({}))).toBe('proposal_required');
    expect(f.counts()).toEqual(before);
  });

  test('adds every first step of an approved matter by askId', async () => {
    f.approved('a');
    for (const title of ['One', 'Two'])
      expect(await f.add({ askId: 'a', title })).toMatchObject({ ok: true, todo: { askId: 'a' } });
  });

  test('refuses a matter the human did not agree to, or one of another session', async () => {
    f.matter('goal', { originMessageId: null });
    f.matter('other', { sessionId: 'neo-b' });
    f.step('theirs', 'other');
    expect(refusal(await f.add({ askId: 'goal' }))).toBe('not_authorized');
    expect(refusal(await f.add({ after: ['theirs'] }))).toBe('not_owned');
  });

  test.each([
    ['a local call', local],
    ['another agent role', agent],
  ])('refuses %s with no input', async (_name, caller) => {
    f.matter('a');
    f.step('live', 'a');
    expect(refusal(await f.add({ askId: 'a' }, caller))).toBe('input_required');
    expect(refusal(await f.add({ after: ['live'] }, caller))).toBe('input_required');
    expect(f.counts().todos).toBe(1);
  });

  test('a source plan needs a human message', async () => {
    f.matter('a');
    f.step('live', 'a');
    f.matter('b');
    f.step('old', 'b', 48 * HOUR);
    for (const after of [['live'], ['old']])
      expect(refusal(await f.add({ after, sourcePlan: 'https://example.com/plan' }))).toBe(
        'source_plan_fixed'
      );
    expect(f.counts()).toEqual({ matters: 2, todos: 2 });
  });

  test('an open result refuses desktop apps', async () => {
    f.matter('a');
    f.step('old', 'a', 48 * HOUR);
    expect(refusal(await f.add({ after: ['old'], desktopApps: ['com.example.notes'] }))).toBe(
      'proposal_required'
    );
  });

  test('a human message still opens its matter, and still joins the matter it names', async () => {
    f.matter('a', { originMessageId: null });
    f.step('old', 'a', 48 * HOUR);
    const opened = await f.add({ input: f.human(), sourcePlan: null });
    expect(opened.ok && opened.todo && f.store.getMatter(opened.todo.askId)?.request).toBe(
      'Please fix the notes'
    );
    const joined = await f.add({ input: f.human(), askId: 'a' });
    expect(joined.ok && joined.todo?.askId).toBe('a');
  });

  test('a goal step still lands in the goal matter', async () => {
    f.matter('goal', { originMessageId: null });
    f.step('earlier', 'goal', 48 * HOUR);
    const added = await f.add({ askId: 'goal' }, sink);
    expect(added.ok && added.todo?.askId).toBe('goal');
  });
});

describe('neo.matter.propose todos placement', () => {
  test('adds chained todos to an approved matter and repeats without adding', async () => {
    f.approved('a');
    const todos = [{ title: 'One' }, { title: 'Two', after: [0] }];
    const added = await f.propose('a', todos);
    if (!added.ok) throw new Error(added.reason);
    expect(f.store.listTodos('a').map(({ title }) => title)).toEqual(['One', 'Two']);
    expect(added.todos?.[1].dependsOn).toEqual([added.todos![0].id]);
    expect((await f.propose('a', todos)).ok).toBe(true);
    expect(f.counts()).toEqual({ matters: 1, todos: 2 });
  });

  test('refuses a todo that continues no step of a matter already under way', async () => {
    f.approved('a');
    f.step('finished', 'a', HOUR);
    expect(refusal(await f.propose('a', [{ title: 'Unrelated' }]))).toBe('not_in_matter');
    expect(refusal(await f.propose('a', [{ title: 'Next', after: ['finished'] }]))).toBeNull();
    expect(f.counts().todos).toBe(2);
  });

  test('a refused todo leaves the whole batch unwritten', async () => {
    f.approved('a');
    f.step('finished', 'a', HOUR);
    const refused = await f.propose('a', [
      { title: 'Next', after: ['finished'] },
      { title: 'Unrelated' },
    ]);
    expect(refusal(refused)).toBe('not_in_matter');
    expect(f.counts().todos).toBe(1);
  });

  test('a todo may follow an earlier one of the same batch', async () => {
    f.approved('a');
    f.step('finished', 'a', 48 * HOUR);
    f.step('live', 'a');
    const added = await f.propose('a', [
      { title: 'Next', after: ['live'] },
      { title: 'Then', after: [0, 'finished'] },
      { title: 'Last', after: [1] },
    ]);
    if (!added.ok) throw new Error(added.reason);
    const [next, then, last] = added.todos!.slice(-3);
    expect(then.dependsOn).toEqual([next.id, 'finished']);
    expect(last.dependsOn).toEqual([then.id]);
  });

  test('refuses a matter the human did not agree to', async () => {
    f.matter('goal', { originMessageId: null });
    expect(refusal(await f.propose('goal', [{ title: 'One' }]))).toBe('not_authorized');
    expect(f.counts().todos).toBe(0);
  });

  test('refuses todos from another role', async () => {
    f.approved('a');
    expect(refusal(await f.propose('a', [{ title: 'One' }], agent))).toBe('not_owned');
    expect(f.counts().todos).toBe(0);
  });
});
