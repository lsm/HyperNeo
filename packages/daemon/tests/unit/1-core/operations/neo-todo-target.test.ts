import { approveMatter } from '../../helpers/approved-matter.ts';
import { todoWork } from '../../helpers/todo-work.ts';
import { describe, expect, test } from 'bun:test';
import { createOperationMcpHandler } from '../../../../src/lib/operations/mcp-adapter.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { createNeoTodoOperations } from '../../../../src/lib/neo/todo-operations.ts';
import { resolveNeoTodoTarget } from '../../../../src/lib/neo/todo-target.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import type { WorkRef } from '../../../../src/lib/drivers/types.ts';
import { createTodoCheckPacks, pendingTodoCheck } from '../../helpers/todo-check-packs.ts';

const full = '10000000-0000-4000-8000-000000000001';

function fixture(
  options: {
    refs?: WorkRef[];
    more?: boolean;
    beforeLookup?: (todos: NeoAskTodoRepository) => void;
    onStart?: (todos: NeoAskTodoRepository, id: string) => void;
  } = {}
) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const todos = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  approveMatter(
    todos,
    todos.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Synthetic ask',
      request: 'Track work',
      createdAt: 1,
    })
  );
  let starts = 0;
  const registry = createOperationRegistry(
    createNeoTodoOperations(
      todos,
      sessions,
      {
        readWorkerStatus: async () => null,
        resolveTarget: (ref: WorkRef) =>
          resolveNeoTodoTarget(ref, async (name) => {
            options.beforeLookup?.(todos);
            const refs = options.refs ?? [{ ...ref, id: full }];
            const exact = refs.find(
              (candidate) =>
                candidate.id === ref.id &&
                candidate.adapter === ref.adapter &&
                candidate.daemon === ref.daemon
            );
            const place = { machine: 'synthetic', name: 'Synthetic place' };
            return {
              kind: 'completed',
              value:
                name === 'work.status'
                  ? exact
                    ? { ok: true, value: { ref: exact } }
                    : { ok: false, reason: 'not_found' }
                  : {
                      places: [
                        {
                          place,
                          lastActivityAt: 1,
                          openCount: refs.length,
                          archivedCount: 0,
                          adapters: [ref.adapter],
                          work: refs.map((ref) => ({
                            ref,
                            title: 'Synthetic worker',
                            place,
                            status: 'running',
                            lastActivityAt: 1,
                          })),
                        },
                      ],
                      unreachable: [],
                      more: options.more ?? false,
                    },
            };
          }),
        advance: async () => {
          starts++;
          const latest = todos.listTodos('ask').at(-1);
          if (latest) options.onStart?.(todos, latest.id);
        },
        recompute: async (todo, patch) => todos.updateTodo(todo, patch, Date.now()),
        proceed: async () => ({ ok: false as const, reason: 'Unexpected dispatch' }),
        retry: async () => ({ ok: false as const, reason: 'Unexpected dispatch' }),
        stop: async () => null,
      },
      () => createTodoCheckPacks(db),
      () => null
    )
  );
  const handler = createOperationMcpHandler(registry, () => ({ sessionId: 'neo', role: 'neo' }));
  const add = async (target: unknown) => {
    const reply = await handler({
      name: 'neo.todo.add',
      input: {
        ...todoWork,
        plan: false,
        after: [],
        askId: 'ask',
        title: 'Synthetic todo',
        check: pendingTodoCheck,
        instruction: 'Perform synthetic work',
        target,
      },
    });
    expect(reply.isError ?? false).toBe(false);
    return JSON.parse(reply.content[0].text);
  };
  const bind = async (ref: WorkRef) => {
    const reply = await handler({
      name: 'neo.todo.add',
      input: {
        ...todoWork,
        plan: false,
        after: [],
        askId: 'ask',
        title: 'Running todo',
        check: pendingTodoCheck,
        instruction: 'Finish the running work.',
        target: { verb: 'bind', ref },
      },
    });
    expect(reply.isError ?? false).toBe(false);
    return JSON.parse(reply.content[0].text);
  };
  return { db, todos, sessions, add, bind, handler, starts: () => starts };
}

describe('todo target identity at the MCP add door', () => {
  test.each(['coding', 'core'])(
    'continue retains the lookup cause only when the %s policy needs a repository',
    async (pack) => {
      const f = fixture({ refs: [] });
      try {
        const todo = f.todos.addTodo(
          'continued',
          'ask',
          {
            title: 'Continue work',
            doneWhen: 'Complete',
            instruction: 'Continue',
            named: { repository: 'example/repo' },
            check:
              pack === 'coding'
                ? {
                    pack,
                    kind: 'pr_merged',
                    params: { urls: ['https://github.com/example/repo/pull/1'] },
                  }
                : pendingTodoCheck,
            approvedAt: 1,
          },
          1,
          'github.com/example/repo'
        );
        f.sessions.bind(todo.id, { adapter: 'hyperneo', id: full }, 1);
        const current = f.todos.updateTodo(todo, { state: 'doing', startedAt: 1 }, 1);
        const reply = await f.handler({
          name: 'neo.todo.continue',
          input: { todoId: todo.id, message: 'Continue' },
        });
        const result = JSON.parse(reply.content[0].text);
        expect(result).toEqual({
          ok: false,
          reason:
            pack === 'coding'
              ? `target_not_found: no hyperneo work matches ${full}.`
              : 'Unexpected dispatch',
        });
        expect(f.todos.getTodo(todo.id)).toEqual(current);
      } finally {
        f.db.close();
      }
    }
  );

  test('dispatch sees the committed todo and target outside the writer transaction', async () => {
    let observed = false;
    const f = fixture({
      onStart: (todos, id) => {
        expect(todos.getTodo(id)).toMatchObject({
          state: 'todo',
          instruction: 'Perform synthetic work',
        });
        expect(todos.listQuestions('ask')).toEqual([]);
        expect(f.sessions.get(id)).toEqual({ verb: 'start', adapter: 'hyperneo' });
        f.db.exec('BEGIN IMMEDIATE');
        f.db.exec('ROLLBACK');
        todos.updateTodo(todos.getTodo(id)!, { state: 'doing', startedAt: 1 }, 1);
        observed = true;
      },
    });
    try {
      expect(await f.add({ verb: 'start', adapter: 'hyperneo' })).toMatchObject({
        ok: true,
        todo: { state: 'doing', startedAt: 1 },
      });
      expect(observed).toBe(true);
      expect(f.starts()).toBe(1);
      expect(f.todos.listTodos('ask')).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });
  test('a bind target stores the resolved reference rather than the supplied prefix', async () => {
    const f = fixture();
    try {
      const ref = { adapter: 'codex-desktop', daemon: 'synthetic-peer', id: full.slice(0, 8) };
      const result = await f.bind(ref);
      expect(result.ok).toBe(true);
      expect(result.todo.state).toBe('doing');
      expect(f.sessions.readRef(result.todo.id)).toEqual({ ...ref, id: full });
      expect(f.starts()).toBe(0);
    } finally {
      f.db.close();
    }
  });
  test('a bind target rejects unknown work and adds no todo', async () => {
    const f = fixture();
    try {
      const result = await f.bind({ adapter: 'codex-desktop', id: 'missing' });
      expect(result).toEqual({ ok: false, reason: expect.stringMatching(/^target_not_found:/) });
      expect(f.todos.listTodos('ask')).toEqual([]);
    } finally {
      f.db.close();
    }
  });
  test('does not add a todo if the ask settles during target lookup', async () => {
    const f = fixture({
      beforeLookup: (todos) => {
        const ask = todos.getMatter('ask')!;
        if (ask.status === 'open')
          todos.settleMatter(ask, 'done', 'Settled during lookup', Date.now());
      },
    });
    try {
      const result = await f.add({ verb: 'send', ref: { adapter: 'hyperneo', id: full } });
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/^placement_changed:/);
      expect(f.todos.listTodos('ask')).toEqual([]);
    } finally {
      f.db.close();
    }
  });
  test('stores the resolved full id for a send target', async () => {
    const f = fixture();
    try {
      const ref = { adapter: 'codex-desktop', daemon: 'synthetic-peer', id: full.slice(0, 8) };
      const result = await f.add({ verb: 'send', ref });
      expect(result.ok).toBe(true);
      expect(f.sessions.get(result.todo.id)?.ref).toEqual({ ...ref, id: full });
      expect(f.starts()).toBe(1);
    } finally {
      f.db.close();
    }
  });
  test('rejects an unknown target before recording or dispatching', async () => {
    const f = fixture();
    try {
      const result = await f.add({
        verb: 'send',
        ref: { adapter: 'codex-desktop', id: 'missing' },
      });
      expect(result).toEqual({ ok: false, reason: expect.stringMatching(/^target_not_found:/) });
      expect(f.todos.listTodos('ask')).toEqual([]);
      expect(f.starts()).toBe(0);
    } finally {
      f.db.close();
    }
  });
  test.each([
    {
      refs: [
        { adapter: 'codex-desktop', id: full },
        { adapter: 'codex-desktop', id: full.replace(/1$/, '2') },
      ],
    },
    { more: true },
    { refs: [{ adapter: 'hyperneo', id: full }] },
    { refs: [{ adapter: 'codex-desktop', daemon: 'another-peer', id: full }] },
  ])('rejects ambiguous, incomplete or differently owned matches: %j', async (options) => {
    const f = fixture(options);
    try {
      const result = await f.add({
        verb: 'send',
        ref: { adapter: 'codex-desktop', id: full.slice(0, 8) },
      });
      expect(result.ok).toBe(false);
      expect(f.todos.listTodos('ask')).toEqual([]);
      expect(f.starts()).toBe(0);
    } finally {
      f.db.close();
    }
  });
  test('keeps a verified exact id even when discovery would be incomplete', async () => {
    const f = fixture({ more: true });
    try {
      const ref = { adapter: 'hyperneo', id: full };
      const result = await f.add({ verb: 'send', ref });
      expect(result.ok).toBe(true);
      expect(f.sessions.get(result.todo.id)?.ref).toEqual(ref);
    } finally {
      f.db.close();
    }
  });
});
