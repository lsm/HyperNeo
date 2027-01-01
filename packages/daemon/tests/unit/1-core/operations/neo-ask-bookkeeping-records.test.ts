import { approveMatter } from '../../helpers/approved-matter.ts';
import { withTodoOperationWork } from '../../helpers/todo-work.ts';
import { createTodoCheckPacks, existingTodoTarget } from '../../helpers/todo-check-packs.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { describe, expect, test } from 'bun:test';
import { pendingTodoCheck } from '../../helpers/todo-check-packs.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import {
  type NeoTodoControls,
  createNeoTodoOperations,
} from '../../../../src/lib/neo/todo-operations.ts';
import { createNeoMatterRecordOperations } from '../../../../src/lib/neo/matter-record-operations.ts';
import {
  createNeoWorkerQuestionWriter,
  createNeoQuestionOperations,
} from '../../../../src/lib/neo/question-operations.ts';
import {
  createOperationRegistry,
  type OperationRegistry,
} from '../../../../src/lib/operations/registry.ts';
import { createDiscoveryOperations } from '../../../../src/lib/operations/discovery.ts';
import { createOperationMcpHandler } from '../../../../src/lib/operations/mcp-adapter.ts';

function setup(overrides: Partial<Pick<NeoTodoControls, 'resolveTarget' | 'advance'>> = {}) {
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
      sourcePlan: null,
      request: 'Synthetic',
      createdAt: 1,
    })
  );
  const todo = store.addTodo(
    'todo',
    ask.id,
    {
      approvedAt: 1,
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
  const registry: OperationRegistry = createOperationRegistry([
    ...createDiscoveryOperations(() => registry),
    ...createNeoTodoOperations(
      store,
      sessions,
      { ...runner, resolveTarget: existingTodoTarget, advance: async () => {} },
      () => [],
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
        ...overrides,
      },
      () => null,
      () => true,
      () => [],
      () => createTodoCheckPacks(db),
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
    const draft = input as { title?: string; request?: string };
    if (
      name === 'neo.matter.propose' &&
      draft.title &&
      draft.request &&
      ['Recorded worker', 'Canonical target batch'].includes(draft.title) &&
      !store.findMatter('neo', null, draft.title)
    )
      approveMatter(
        store,
        store.openMatter({
          id: crypto.randomUUID(),
          projectId: null,
          sessionId: 'neo',
          originMessageId: null,
          title: draft.title,
          sourcePlan: null,
          request: draft.request,
          createdAt: 1,
        })
      );
    const reply = await handler({ name, input: withTodoOperationWork(name, input) });
    if (reply.isError) throw new Error(reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  return { db, store, sessions, ask, todo, runner, calls, call, audits };
}

describe('todo and ask bookkeeping records through MCP', () => {
  test('a proposal retry lists parent work first and children in creation order', async () => {
    const h = setup();
    try {
      for (const [id, createdAt] of [
        ['a', 3],
        ['z', 2],
        ['b', 2],
      ] as const) {
        h.store.openMatter({ ...h.ask, id, parentId: h.ask.id, title: id, createdAt });
        h.store.addTodo(id, id, { ...h.todo, title: id }, 4);
      }
      const retry = await h.call('neo.matter.propose', {
        title: h.ask.title,
        request: h.ask.request,
        sourcePlan: null,
      });
      expect(retry).toMatchObject({
        ok: true,
        matter: { id: h.ask.id },
        todos: [{ id: h.todo.id }, { id: 'z' }, { id: 'b' }, { id: 'a' }],
      });
      expect(h.calls).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('a missing dependency is refused before dispatch without direct todo list reads', async () => {
    const h = setup();
    try {
      const unexpected = () => {
        throw new Error('Unexpected direct planning read');
      };
      h.store.proposalTodos = unexpected;
      h.store.listFamilyTodos = unexpected;
      const reply = await h.call('neo.matter.propose', {
        title: h.ask.title,
        request: h.ask.request,
        sourcePlan: null,
        todos: [
          {
            title: 'Follow up',
            instruction: 'Verify the result',
            plan: false,
            check: pendingTodoCheck,
            after: ['missing'],
          },
        ],
      });
      expect(reply).toMatchObject({
        ok: false,
        reason: expect.stringContaining('dependency_not_found:'),
      });
      expect(h.store.listTodos(h.ask.id)).toEqual([h.todo]);
      expect(h.calls).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('a proposal without new todos returns the approved matter without a direct title lookup', async () => {
    const h = setup();
    try {
      for (const id of ['z', 'a']) {
        h.store.openMatter({
          id,
          parentId: h.ask.id,
          projectId: null,
          sessionId: h.ask.sessionId,
          originMessageId: null,
          title: id,
          sourcePlan: null,
          request: 'Filed work',
          createdAt: 2,
        });
        h.store.addTodo(
          id,
          id,
          { title: id, doneWhen: 'Done', check: null, instruction: null, named: null },
          2
        );
      }
      h.store.findMatter = () => {
        throw new Error('Unexpected direct title lookup');
      };
      const reply = await h.call('neo.matter.propose', {
        title: h.ask.title,
        request: h.ask.request,
        sourcePlan: null,
      });
      expect(reply).toMatchObject({
        ok: true,
        matter: { id: h.ask.id },
        todos: [{ id: h.todo.id }, { id: 'z' }, { id: 'a' }],
      });
      expect(h.calls).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test.each(['open', 'done'] as const)(
    'reopening a %s ask does not revalidate an already-recorded worker',
    async (state) => {
      let gone = false;
      const h = setup({
        resolveTarget: async (ref) =>
          gone
            ? { reason: { ok: false as const, reason: 'target_not_found: removed worker' } }
            : { value: ref },
      });
      try {
        const input = {
          title: 'Recorded worker',
          sourcePlan: null,
          request: 'Track existing work',
          todos: [
            {
              plan: false,
              after: [],
              title: 'Worker task',
              check: pendingTodoCheck,
              instruction: 'Work',
              target: { verb: 'send', ref: { adapter: 'hyperneo', id: 'synthetic-worker' } },
            },
          ],
        };
        const first = await h.call('neo.matter.propose', input);
        expect(first.ok).toBe(true);
        if (state === 'done') {
          h.store.openMatter({
            id: 'recorded-child',
            parentId: first.matter.id,
            projectId: null,
            sessionId: first.matter.sessionId,
            originMessageId: null,
            title: 'Child',
            sourcePlan: null,
            request: 'Filed work',
            createdAt: 1,
          });
          h.store.settleMatter(first.matter, 'done', 'Finished', 2);
        }
        const before = h.store.listTodos(first.matter.id);
        gone = true;
        h.store.proposalTodos = () => {
          throw new Error('Unexpected direct todo refresh');
        };
        const again = await h.call('neo.matter.propose', input);
        expect(again).toMatchObject({
          ok: true,
          matter: { id: first.matter.id, status: state },
          todos: [{ id: first.todos[0].id }],
        });
        expect(h.store.listTodos(first.matter.id)).toEqual(before);
        expect(h.calls).toEqual([]);
      } finally {
        h.db.close();
      }
    }
  );

  test('a settled ask returns its bookkeeping receipt before resolving a new homeless target', async () => {
    const h = setup({
      resolveTarget: async () => ({
        reason: { ok: false, reason: 'target_not_found: removed worker' },
      }),
    });
    try {
      h.store.openMatter({
        id: 'settled-child',
        parentId: h.ask.id,
        projectId: null,
        sessionId: h.ask.sessionId,
        originMessageId: null,
        title: 'Child',
        sourcePlan: null,
        request: 'Filed work',
        createdAt: 1,
      });
      h.store.settleMatter(h.ask, 'done', 'Finished', 2);
      const before = h.store.listTodos(h.ask.id);
      const reply = await h.call('neo.matter.propose', {
        sourcePlan: null,
        title: h.ask.title,
        request: 'Track work',
        todos: [
          {
            plan: false,
            after: [],
            title: 'New task',
            check: pendingTodoCheck,
            instruction: 'Work',
            target: { verb: 'send', ref: { adapter: 'hyperneo', id: 'missing' } },
          },
        ],
      });
      expect(reply).toMatchObject({
        ok: true,
        matter: { id: h.ask.id },
        records: [expect.stringContaining('ask_settled:')],
      });
      expect(h.store.listTodos(h.ask.id)).toEqual(before);
      expect(h.calls).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test.each([0, 1])(
    'an unknown target at batch position %s refuses the whole ask before writes or dispatch',
    async (position) => {
      const starts: string[] = [];
      const h = setup({
        resolveTarget: async (ref) =>
          ref.id === 'missing'
            ? { reason: { ok: false as const, reason: 'target_not_found: missing' } }
            : { value: { ...ref, id: '10000000-0000-4000-8000-000000000001' } },
        advance: async () => {
          starts.push('advance');
        },
      });
      try {
        const before = h.store.listMatters(null, 100);
        h.store.findMatter = () => {
          throw new Error('Unexpected direct eligibility lookup');
        };
        const todos = ['10000000', 'missing'].map((id, index) => ({
          plan: false,
          after: [],
          title: `Batch item ${index}`,
          check: pendingTodoCheck,
          instruction: 'Work',
          target: { verb: 'send', ref: { adapter: 'hyperneo', id } },
        }));
        if (position === 0) todos.reverse();
        const result = await h.call('neo.matter.propose', {
          sourcePlan: null,
          title: 'Invalid target batch',
          request: 'Track batch',
          todos,
        });
        expect(result).toMatchObject({
          ok: false,
          reason: expect.stringContaining('proposal_todos:'),
        });
        expect(h.store.listMatters(null, 100)).toEqual(before);
        expect(starts).toEqual([]);
        expect(h.calls).toEqual([]);
      } finally {
        h.db.close();
      }
    }
  );

  test('ask.open stores the pre-resolved canonical references for every target', async () => {
    const lookups: string[] = [];
    const h = setup({
      resolveTarget: async (ref) => {
        lookups.push(ref.id);
        return {
          value: {
            ...ref,
            id: `10000000-0000-4000-8000-00000000000${ref.id === 'short-a' ? 1 : 2}`,
          },
        };
      },
    });
    try {
      const result = await h.call('neo.matter.propose', {
        sourcePlan: null,
        title: 'Canonical target batch',
        request: 'Track batch',
        todos: ['short-a', 'short-b'].map((id) => ({
          plan: false,
          after: [],
          title: id,
          check: pendingTodoCheck,
          instruction: `Task ${id}`,
          target: { verb: 'send', ref: { adapter: 'hyperneo', id } },
        })),
      });
      expect(result.ok).toBe(true);
      expect(lookups).toEqual(['short-a', 'short-b']);
      const stored = (id: string) =>
        JSON.parse(
          (
            h.db.prepare('SELECT target FROM neo_todo_sessions WHERE todo_id = ?').get(id) as {
              target: string;
            }
          ).target
        ).ref.id;
      expect(result.todos.map((todo: { id: string }) => stored(todo.id)).sort()).toEqual([
        '10000000-0000-4000-8000-000000000001',
        '10000000-0000-4000-8000-000000000002',
      ]);
      expect(h.calls).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('refused settlement preserves failure diagnostics and keeps the ask open', async () => {
    const h = setup();
    try {
      h.store.updateTodo(
        h.todo,
        { state: 'blocked', blockedBy: 'failure', blockedReason: 'check_failed: build exited 7' },
        2
      );
      const before = h.store.getTodo(h.todo.id);
      expect(
        await h.call('neo.matter.settle', {
          matterId: h.ask.id,
          status: 'done',
          outcome: 'Too soon',
        })
      ).toMatchObject({
        ok: false,
        reason: expect.stringContaining('todos_unfinished:'),
      });
      expect(h.store.getTodo(h.todo.id)).toEqual(before);
      expect(h.store.getMatter(h.ask.id)?.status).toBe('open');
      expect(h.calls).toEqual([]);
    } finally {
      h.db.close();
    }
  });
  test('the agent-visible question description explains stale todo references', async () => {
    const h = setup();
    try {
      const described = await h.call('operations.describe', { name: 'neo.question.ask' });
      expect(described).toMatchObject({ found: true });
      expect(described.description).toContain('Otherwise supply retireWhen {pack,kind,params}.');
      expect(described.description).toContain(
        'supply it explicitly for a missing check or invalid, foreign, done or removed todo'
      );
      expect(described.description).toContain(
        'With an explicit check, an unusable todo produces an unlinked card and todo_closed.'
      );
    } finally {
      h.db.close();
    }
  });
  test('a settled-ask retry records the different-title remedy without adding work', async () => {
    const h = setup();
    try {
      h.store.openMatter({
        id: 'child',
        parentId: h.ask.id,
        projectId: null,
        sessionId: h.ask.sessionId,
        originMessageId: null,
        title: 'Child card',
        sourcePlan: null,
        request: 'Filed work',
        createdAt: 1,
      });
      h.store.settleMatter(h.ask, 'done', 'Finished request', 2);
      const before = h.store.listTodos(h.ask.id);
      const result = await h.call('neo.matter.propose', {
        sourcePlan: null,
        title: h.ask.title,
        request: 'Follow-up',
        todos: [
          {
            plan: false,
            after: [],
            title: 'New task',
            instruction: 'Do the step.',
            check: pendingTodoCheck,
          },
        ],
      });
      expect(result).toMatchObject({
        ok: true,
        matter: { id: h.ask.id, status: 'done' },
        records: [expect.stringContaining('Open a new ask for it with a different title')],
      });
      expect(h.store.listTodos(h.ask.id)).toEqual(before);
      expect(h.calls).toEqual([]);
    } finally {
      h.db.close();
    }
  });
  test('settling unfinished todos is refused without relabeling work', async () => {
    const h = setup();
    try {
      const before = h.store.getTodo(h.todo.id);
      expect(
        await h.call('neo.matter.settle', {
          matterId: h.ask.id,
          status: 'done',
          outcome: 'Too soon',
        })
      ).toMatchObject({
        ok: false,
        reason: expect.stringContaining('todos_unfinished:'),
      });
      expect(h.store.getTodo(h.todo.id)).toEqual(before);
      expect(h.store.getMatter(h.ask.id)?.status).toBe('open');
      expect(h.calls).toEqual([]);
    } finally {
      h.db.close();
    }
  });
  test('refused done keeps a card-blocked todo and its unanswered worker card', async () => {
    const h = setup();
    try {
      const ref = { adapter: 'hyperneo', id: 'worker' };
      h.sessions.create(h.todo.id, { verb: 'send', ref });
      h.sessions.recordRef(h.todo.id, ref, 2);
      h.store.updateTodo(h.todo, { state: 'doing', startedAt: 2 }, 2);
      const writer = createNeoWorkerQuestionWriter(
        h.store,
        h.sessions,
        () => 'en',
        async () => ({
          ...ref,
          name: 'Worker',
          label: 'HyperNeo · Worker',
          provider: 'HyperNeo',
          link: null,
        })
      );
      const question = await writer(ref, {
        todoId: h.todo.id,
        kind: 'question',
        title: 'Which target?',
        options: ['First', 'Second'],
        language: 'en',
        report: 'A human decision is required.',
      });
      expect(question).toMatchObject({
        ok: true,
        question: { state: 'open', answer: null, answeredBy: null },
      });
      expect(h.store.getTodo(h.todo.id)).toMatchObject({
        state: 'blocked',
        blockedBy: 'waiting',
      });
      const result = await h.call('neo.matter.settle', {
        matterId: h.ask.id,
        status: 'done',
        outcome: 'Closed without a verified outcome',
      });
      expect(result).toMatchObject({
        ok: false,
        reason: expect.stringContaining('todos_unfinished:'),
      });
      expect(h.store.getTodo(h.todo.id)).toMatchObject({
        state: 'blocked',
        blockedBy: 'waiting',
      });
      expect(h.store.getMatter(h.ask.id)?.status).toBe('open');
      expect(h.store.listQuestions(h.ask.id)).toMatchObject([
        { state: 'open', answer: null, answeredBy: null },
      ]);
      expect(h.calls).toEqual([]);
    } finally {
      h.db.close();
    }
  });
  test.each(['done', 'removed'] as const)(
    'a question about a %s todo opens at ask level with a record',
    async (state) => {
      const h = setup();
      try {
        h.store.updateTodo(h.todo, { state }, 2);
        const result = await h.call('neo.question.ask', {
          retireWhen: pendingTodoCheck,
          askId: h.ask.id,
          todoId: h.todo.id,
          kind: 'choice',
          options: ['Continue'],
          text: 'What should happen next?',
        });
        expect(result).toMatchObject({
          ok: true,
          records: [expect.stringContaining('todo_closed:')],
          question: { state: 'open' },
        });
        expect(result.question.todoId ?? null).toBeNull();
        expect(h.calls).toEqual([]);
      } finally {
        h.db.close();
      }
    }
  );
});
