import { approveMatter } from '../../helpers/approved-matter.ts';
import { withTodoOperationWork } from '../../helpers/todo-work.ts';
import { existingTodoTarget } from '../../helpers/todo-check-packs.ts';
import { historicalAsk } from '../../helpers/accepted-ask.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { createTodoCheckPacks, pendingTodoCheck } from '../../helpers/todo-check-packs.ts';
import { describe, expect, test } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import { createNeoTodoOperations } from '../../../../src/lib/neo/todo-operations.ts';
import { createNeoMatterRecordOperations } from '../../../../src/lib/neo/matter-record-operations.ts';
import { createNeoQuestionOperations } from '../../../../src/lib/neo/question-operations.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { createOperationMcpHandler } from '../../../../src/lib/operations/mcp-adapter.ts';

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db);
  const store = new NeoAskTodoRepository(db),
    sessions = new NeoTodoSessionRepository(db);
  const ask = approveMatter(
    store,
    store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Synthetic',
      request: 'Synthetic',
      createdAt: 1,
    })
  );
  const todo = store.addTodo(
    'todo',
    ask.id,
    {
      title: 'Synthetic task',
      doneWhen: 'Result observed',
      instruction: 'Work',
      check: null,
      named: null,
    },
    1
  );
  const calls: string[] = [];
  const runner = createNeoTodoRunner({
    limits: () => ({ running: 99, perGroup: 99 }),
    write: gatewayFor(db).run.bind(gatewayFor(db)),
    store,
    sessions,
    packs: () => [],
    invoke: async (_caller, name) => {
      calls.push(name);
      throw new Error('Unexpected worker call');
    },
    tell: async () => {},
    attend: async () => {},
    changed: () => {},
  });
  const registry = createOperationRegistry([
    ...createNeoTodoOperations(
      store,
      sessions,
      {
        ...runner,
        resolveTarget: (ref) => {
          calls.push('resolveTarget');
          return existingTodoTarget(ref);
        },
        advance: async () => {},
      },
      () => createTodoCheckPacks(db),
      () => null
    ),
    ...createNeoMatterRecordOperations(
      store,
      sessions,
      {
        ...runner,
        resolveTarget: existingTodoTarget,
        stop: async () => null,
        advance: async () => {},
      },
      () => null,
      () => true,
      () => [],
      () => createTodoCheckPacks(db),
      undefined,
      undefined,
      { gateway: gatewayFor(db), changed: () => {} }
    ),
    ...createNeoQuestionOperations(store, async () => {}),
  ]);
  const audits: unknown[] = [];
  const handler = createOperationMcpHandler(
    registry,
    () => ({ sessionId: 'neo', role: 'neo' }),
    (entry) => {
      audits.push(entry);
    }
  );
  const call = async (name: string, input: unknown) => {
    const reply = await handler({ name, input: withTodoOperationWork(name, input) });
    expect(reply.isError, reply.content[0].text).not.toBe(true);
    return JSON.parse(reply.content[0].text);
  };
  return { db, store, sessions, ask, todo, runner, calls, call, audits };
}

describe('todo and ask bookkeeping records through MCP', () => {
  test('opens an ask with an existing worker and leaves its start to the queue', async () => {
    const h = setup();
    try {
      historicalAsk(h.store, 'neo', 'Existing worker');
      const ref = { adapter: 'hyperneo', id: '10000000-0000-4000-8000-000000000001' };
      const result = await h.call('neo.matter.propose', {
        sourcePlan: null,
        title: 'Existing worker',
        request: 'Track its result',
        todos: [
          {
            plan: false,
            after: [],
            title: 'Worker task',
            check: pendingTodoCheck,
            instruction: 'Work',
            target: { verb: 'send', ref },
          },
        ],
      });
      expect(result.ok).toBe(true);
      expect(h.sessions.get(result.todos[0].id)?.ref).toEqual(ref);
      expect(h.calls).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test.each(['neo.todo.continue'])(
    '%s on unstarted work records without dispatch',
    async (name) => {
      const h = setup();
      try {
        const before = h.store.getTodo(h.todo.id),
          questions = h.store.listQuestions(h.ask.id);
        expect(await h.call(name, { todoId: h.todo.id, message: 'Continue' })).toMatchObject({
          ok: true,
          records: [expect.stringMatching(/^(not_started|not_retryable):/)],
        });
        expect(h.store.getTodo(h.todo.id)).toEqual(before);
        expect(h.store.listQuestions(h.ask.id)).toEqual(questions);
        expect(h.calls).toEqual([]);
        expect(h.audits).toMatchObject([{ accepted: true }]);
      } finally {
        h.db.close();
      }
    }
  );
  test('neo.todo.continue without a message is refused unless the todo failed', async () => {
    const h = setup();
    try {
      h.store.updateTodo(h.todo, { state: 'doing', startedAt: 1 }, 1);
      const ref = { adapter: 'hyperneo', id: 'worker' };
      h.sessions.create(h.todo.id, { verb: 'send', ref });
      h.sessions.recordRef(h.todo.id, ref, 1);
      expect(h.sessions.readRef(h.todo.id)).toEqual(ref);
      const before = h.store.getTodo(h.todo.id);
      expect(await h.call('neo.todo.continue', { todoId: h.todo.id })).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/^message_required:/),
      });
      expect(h.store.getTodo(h.todo.id)).toEqual(before);
      expect(h.calls).toEqual([]);
    } finally {
      h.db.close();
    }
  });
  test.each(['neo.todo.add', 'neo.todo.edit', 'neo.todo.continue', 'neo.todo.remove'])(
    '%s on a settled ask answers without mutation',
    async (name) => {
      const h = setup();
      try {
        h.store.settleMatter(h.ask, 'dropped', 'Human dropped it', 2);
        const before = h.store.listTodos(h.ask.id);
        expect(
          await h.call(name, {
            plan: false,
            after: [],
            check: pendingTodoCheck,
            instruction: 'Do the step.',
            askId: h.ask.id,
            todoId: h.todo.id,
            title: 'Extra',
            doneWhen: 'Checked',
            message: 'Continue',
            reason: 'Recorded',
            ref: { adapter: 'hyperneo', id: 'worker' },
          })
        ).toMatchObject(
          name === 'neo.todo.add'
            ? { ok: false, reason: expect.stringContaining('not_authorized:') }
            : { ok: true, records: [expect.stringContaining('ask_settled:')] }
        );
        expect(h.store.listTodos(h.ask.id)).toEqual(before);
        expect(h.store.getMatter(h.ask.id)?.status).toBe('dropped');
        expect(h.calls).toEqual([]);
      } finally {
        h.db.close();
      }
    }
  );
  test.each(['unknown', 'todo'])(
    'invalid replacement %s is recorded while removal succeeds',
    async (replacedBy) => {
      const h = setup();
      try {
        expect(
          await h.call('neo.todo.remove', { todoId: h.todo.id, replacedBy, reason: 'Superseded' })
        ).toMatchObject({
          ok: true,
          records: [expect.stringContaining('replacement_missing:')],
          todo: { state: 'removed', replacedBy: null, reason: 'Superseded' },
        });
        expect(h.store.getTodo(h.todo.id)).toMatchObject({ state: 'removed', replacedBy: null });
      } finally {
        h.db.close();
      }
    }
  );
});
