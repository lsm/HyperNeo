import { approveMatter } from '../../helpers/approved-matter.ts';
import { withTodoOperationWork } from '../../helpers/todo-work.ts';
import { describe, expect, test } from 'bun:test';
import { historicalAsk } from '../../helpers/accepted-ask.ts';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { createNeoMatterRecordOperations } from '../../../../src/lib/neo/matter-record-operations.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { createNeoTodoOperations } from '../../../../src/lib/neo/todo-operations.ts';
import { wireNeoTodoMutations } from '../../../../src/lib/neo/todo-mutation-operation.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import {
  createTodoCheckPacks,
  existingTodoTarget,
  pendingTodoCheck,
} from '../../helpers/todo-check-packs.ts';

const caller: OperationCaller = { source: 'mcp', sessionId: 'synthetic-neo', role: 'neo' };

function setup() {
  const told: string[] = [];
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db);
  const store = new NeoAskTodoRepository(db);
  historicalAsk(store, 'synthetic-neo', 'Plan');
  const sessions = new NeoTodoSessionRepository(db);
  const packs = createTodoCheckPacks(db);
  const runner = createNeoTodoRunner({
    limits: () => ({ running: 99, perGroup: 99 }),
    write: gatewayFor(db).run.bind(gatewayFor(db)),
    store,
    sessions,
    packs: () => packs,
    tell: async () => {},
    attend: async (event) => void told.push(String(event.facts.text)),
    changed: () => {},
    invoke: async () => ({ kind: 'completed', value: { ok: true, value: {} } }),
  });
  const controls = { ...runner, resolveTarget: existingTodoTarget };
  const gateway = gatewayFor(db);
  const operations = [
    ...wireNeoTodoMutations(
      (writeHold) =>
        createNeoTodoOperations(
          store,
          sessions,
          controls,
          () => packs,
          () => null,
          undefined,
          undefined,
          writeHold
        ),
      {
        gateway,
        write: gateway.run.bind(gateway),
        packs: () => packs,
        artifact: () => null,
        stop: async () => null,
        resolveTarget: existingTodoTarget,
        advance: () => runner.advance(),
        changed: () => {},
        project: async (todos) => [...todos],
      }
    ),
    ...createNeoMatterRecordOperations(
      store,
      sessions,
      controls,
      () => null,
      (id) => id === caller.sessionId,
      () => [],
      () => packs,
      undefined,
      { gateway: gatewayFor(db), changed: () => {} }
    ),
  ];
  const invoke = async (name: string, input: unknown) => {
    const op = operations.find((candidate) => candidate.name === name)!;
    return (await op.execute(op.inputSchema.parse(withTodoOperationWork(name, input)), caller)) as {
      ok: boolean;
      reason?: string;
      todo: NeoTodo;
      todos: NeoTodo[];
    };
  };
  const step = (title: string, after: (string | number)[] = []) => ({
    check: pendingTodoCheck,
    title,
    instruction: `Do ${title}.`,
    doneWhen: 'Result verified',
    plan: false,
    after,
  });
  return { db, store, sessions, runner, told, invoke, step };
}

const work = {
  instruction: 'Do B.',
  target: { verb: 'send', ref: { adapter: 'hyperneo', id: 'w' } },
};

async function approvedPlan() {
  const world = setup();
  const opened = await world.invoke('neo.matter.propose', {
    sourcePlan: null,
    title: 'Plan',
    request: 'Plan',
    todos: [world.step('A'), world.step('B')],
  });
  const [first, second] = opened.todos.map((todo) => world.store.getTodo(todo.id)!);
  world.store.updateTodo(
    first,
    { state: 'done', evidence: 'Done.', startedAt: 3, finishedAt: 4 },
    4
  );
  world.store.retireQuestions(first.askId, 5);
  return { ...world, first, second };
}

describe('todos given work later', () => {
  test("an approved step with nothing to run it is the sweep's to tell, not the runner's", async () => {
    const { db, sessions, runner, told, second } = await approvedPlan();
    try {
      expect(sessions.queueFacts().unworked).toEqual([second.id]);
      await runner.refresh(() => {});
      await runner.refresh(() => {});
      expect(told).toEqual([]);
      expect(sessions.neoStepFacts().unapproved).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('edit gives a waiting step its work and the queue picks it up', async () => {
    const { db, store, sessions, invoke, second } = await approvedPlan();
    try {
      store.updateTodo(second, { approvedAt: 1 }, 1);
      const edited = await invoke('neo.todo.edit', { todoId: second.id, ...work });
      expect(edited.ok).toBe(true);
      expect(store.getTodo(second.id)?.instruction).toBe('Do B.');
      expect(sessions.get(second.id)?.verb).toBe('send');
      expect(sessions.queueFacts().unworked).toEqual([]);
      expect(store.getTodo(second.id)?.startedAt).not.toBeNull();
    } finally {
      db.close();
    }
  });

  test('a queued start can change workers repeatedly without replacing its brief', async () => {
    const { db, store, sessions, invoke, second } = await approvedPlan();
    try {
      const original = { verb: 'start', adapter: 'hyperneo', sandbox: true } as const;
      sessions.create(second.id, original);
      const target = {
        verb: 'start' as const,
        adapter: 'codex-desktop',
        provider: 'openai',
        model: 'gpt-5.4',
        effort: 'high',
      };
      for (const effort of ['high', 'medium']) {
        const next = { ...target, effort };
        expect(await invoke('neo.todo.edit', { todoId: second.id, target: next })).toMatchObject({
          ok: true,
        });
        expect(sessions.get(second.id)).toEqual({ ...original, ...next });
        expect(store.getTodo(second.id)?.instruction).toBe(second.instruction);
      }
      store.updateTodo(second, { state: 'doing', startedAt: 10 }, 10);
      expect(await invoke('neo.todo.edit', { todoId: second.id, target })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('has_work'),
      });
      expect(sessions.get(second.id)).toMatchObject({ effort: 'medium' });
    } finally {
      db.close();
    }
  });

  test('an unstarted step’s instruction can change but never clear, and a target needs one', async () => {
    const { db, store, invoke, first, second } = await approvedPlan();
    try {
      expect(
        await invoke('neo.todo.edit', { todoId: second.id, target: work.target })
      ).toMatchObject({ ok: false, reason: expect.stringContaining('work_incomplete') });
      await expect(
        invoke('neo.todo.edit', { todoId: second.id, instruction: '  ' })
      ).rejects.toThrow();
      expect(
        await invoke('neo.todo.edit', { todoId: second.id, instruction: 'Do B carefully.' })
      ).toMatchObject({ ok: true });
      expect(store.getTodo(second.id)?.instruction).toBe('Do B carefully.');
      expect(await invoke('neo.todo.edit', { todoId: first.id, ...work })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('has_work'),
      });
      await invoke('neo.todo.edit', { todoId: second.id, ...work });
      expect(await invoke('neo.todo.edit', { todoId: second.id, ...work })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('has_work'),
      });
    } finally {
      db.close();
    }
  });

  test.each([false, true])(
    'a removed step whose worker never started comes back with the work it is given (desktop %p)',
    async (desktop) => {
      const { db, store, sessions, invoke, second } = await approvedPlan();
      try {
        if (desktop)
          db.prepare('UPDATE neo_todos SET desktop_apps = ? WHERE id = ?').run(
            '[{"bundleId":"com.apple.finder","name":"Finder"}]',
            second.id
          );
        const place = { machine: 'synthetic-machine', folder: '/synthetic/repo', name: 'repo' };
        sessions.create(second.id, { verb: 'start', adapter: 'hyperneo' });
        store.updateTodo(
          second,
          { state: 'removed', reason: 'Started without a place.', startedAt: 5, finishedAt: 6 },
          6
        );
        expect(
          await invoke('neo.todo.edit', { todoId: second.id, instruction: 'Do B.' })
        ).toMatchObject({ ok: false, reason: expect.stringContaining('todo_removed') });
        const target = { verb: 'start' as const, adapter: 'hyperneo', place };
        expect(
          await invoke('neo.todo.edit', { todoId: second.id, instruction: 'Do B.', target })
        ).toMatchObject({ ok: true });
        const restored = store.getTodo(second.id)!;
        expect(restored).toMatchObject({ reason: null, finishedAt: null });
        expect(restored.state).not.toBe('removed');
        expect(restored.startedAt).toBeGreaterThan(6);
        expect(sessions.get(second.id)).toEqual(target);
        sessions.bind(second.id, { adapter: 'hyperneo', id: 'w' }, 7);
        store.updateTodo(store.getTodo(second.id)!, { state: 'removed' }, 8);
        expect(
          await invoke('neo.todo.edit', { todoId: second.id, instruction: 'Do B.', target })
        ).toMatchObject({ ok: false, reason: expect.stringContaining('has_work') });
      } finally {
        db.close();
      }
    }
  );

  test('coding work with a start target but no place is refused when added or edited', async () => {
    const { db, store, sessions, invoke, step } = setup();
    try {
      const ask = approveMatter(
        store,
        store.openMatter({
          id: 'coding-ask',
          projectId: null,
          sessionId: caller.sessionId!,
          originMessageId: 'coding-origin',
          title: 'Coding',
          sourcePlan: null,
          request: 'Coding',
          createdAt: 1,
        })
      );
      db.prepare('UPDATE neo_matters SET repo = ? WHERE id = ?').run('synthetic/repo', ask.id);
      store.addTodo(
        'repository-anchor',
        ask.id,
        {
          title: 'Repository context',
          doneWhen: 'Observed',
          check: null,
          instruction: null,
          named: null,
        },
        1,
        'synthetic/repo'
      );
      const placeless = {
        instruction: 'Do it.',
        target: { verb: 'start', adapter: 'hyperneo' },
      };
      expect(
        await invoke('neo.todo.add', {
          askId: ask.id,
          ...step('New'),
          check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'synthetic' } },
          ...placeless,
        })
      ).toMatchObject({ ok: false, reason: expect.stringMatching(/^place_required:/) });
      expect(store.listTodos(ask.id).map((todo) => todo.id)).toEqual(['repository-anchor']);
      const waiting = store.addTodo(
        'waiting',
        ask.id,
        {
          approvedAt: 1,
          title: 'Waiting',
          doneWhen: 'Result verified',
          check: null,
          instruction: null,
          named: null,
        },
        2,
        'synthetic/repo'
      );
      expect(await invoke('neo.todo.edit', { todoId: waiting.id, ...placeless })).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/^place_required:/),
      });
      expect(store.getTodo(waiting.id)).toEqual(waiting);
      expect(sessions.get(waiting.id)).toBeNull();
    } finally {
      db.close();
    }
  });

  test.each(['ask', 'todo'] as const)(
    'core evidence target edits preserve %s repository placement',
    async (source) => {
      const { db, store, sessions, invoke, step } = setup();
      try {
        const ask = store.openMatter({
          id: 'stored',
          title: 'Stored',
          sourcePlan: null,
          request: 'Stored',
          sessionId: caller.sessionId!,
          projectId: null,
          originMessageId: null,
          createdAt: 1,
        });
        if (source === 'ask')
          db.prepare('UPDATE neo_matters SET repo = ? WHERE id = ?').run('synthetic/ask', ask.id);
        const todo = store.addTodo(
          'stored-step',
          ask.id,
          { ...step('Stored step'), instruction: null, named: null },
          2,
          source === 'todo' ? 'synthetic/todo' : null
        );
        const target = { instruction: 'Work', target: { verb: 'start', adapter: 'hyperneo' } };
        expect(await invoke('neo.todo.edit', { todoId: todo.id, ...target })).toMatchObject({
          ok: false,
          reason: expect.stringMatching(/^place_required:/),
        });
        expect(
          await invoke('neo.todo.edit', {
            todoId: todo.id,
            ...target,
            check: { pack: 'core', kind: 'unknown', params: {} },
          })
        ).toMatchObject({ ok: false, reason: expect.stringMatching(/^place_required:/) });
        expect(store.getTodo(todo.id)).toEqual(todo);
        expect(sessions.get(todo.id)).toBeNull();
      } finally {
        db.close();
      }
    }
  );
});
