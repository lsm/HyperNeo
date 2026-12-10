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
    attend: async () => {},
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
      todos: (Omit<NeoTodo, 'askId'> & { matterId: string })[];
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
  return { db, store, sessions, invoke, step };
}

describe('todo dependencies', () => {
  test('a plan names which earlier steps each step waits for', async () => {
    const { db, invoke, step } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Plan',
        request: 'Plan with a join',
        todos: [step('A'), step('B', []), step('C', [0, 1])],
      });
      expect(opened.ok).toBe(true);
      const [a, b, c] = opened.todos;
      expect(a.dependsOn).toEqual([]);
      expect(b.dependsOn).toEqual([]);
      expect(c.dependsOn).toEqual([a.id, b.id]);
    } finally {
      db.close();
    }
  });

  test('missing, self and circular dependencies are refused', async () => {
    const { db, store, invoke, step } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Plan',
        request: 'Plan',
        todos: [step('A'), step('B', [0])],
      });
      const [a, b] = opened.todos;
      const askId = a.matterId;
      expect(await invoke('neo.todo.add', { askId, ...step('C', ['no-such-todo']) })).toMatchObject(
        { ok: false, reason: expect.stringContaining('dependency_not_found') }
      );
      expect(await invoke('neo.todo.edit', { todoId: a.id, after: [a.id] })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('self_dependency'),
      });
      expect(await invoke('neo.todo.edit', { todoId: a.id, after: [b.id] })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('dependency_cycle'),
      });
      expect(store.getTodo(a.id)?.dependsOn).toEqual([]);
      expect(await invoke('neo.todo.edit', { todoId: b.id, after: [] })).toMatchObject({
        ok: true,
      });
      expect(store.getTodo(b.id)?.dependsOn).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('a bad reference anywhere in a plan refuses the whole plan before anything is saved', async () => {
    const { db, store, invoke, step } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Plan',
        request: 'Plan with a forward reference',
        todos: [step('A'), step('B', [2]), step('C')],
      });
      expect(opened).toMatchObject({ ok: false, reason: expect.stringContaining('dependency') });
      expect(store.listTodos(store.listOpenMatters()[0].id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('start on a step that waits for unfinished steps approves it without dispatching', async () => {
    const { db, invoke, step } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Plan',
        request: 'Plan',
        todos: [step('A')],
      });
      const added = await invoke('neo.todo.add', {
        askId: opened.todos[0].matterId,
        ...step('B', [opened.todos[0].id]),
        instruction: 'Do B.',
        target: { verb: 'send', ref: { adapter: 'hyperneo', id: 'w' } },
        start: true,
      });
      expect(added).toMatchObject({ ok: true, todo: { state: 'todo', startedAt: null } });
      expect(added.todo.approvedAt).not.toBeNull();
    } finally {
      db.close();
    }
  });

  test('a repeated plan that changes what a recorded step waits for says to use edit', async () => {
    const { db, invoke, step } = setup();
    try {
      const plan = { title: 'Plan', sourcePlan: null, request: 'Plan' };
      await invoke('neo.matter.propose', { ...plan, todos: [step('A'), step('B', [0])] });
      const again = (await invoke('neo.matter.propose', {
        ...plan,
        todos: [step('A'), step('B', [])],
      })) as unknown as { records?: string[] };
      expect(again.records).toEqual([expect.stringContaining('neo.todo.edit')]);
    } finally {
      db.close();
    }
  });

  test('the queue keeps a step waiting on a failed step in a settled card', () => {
    const { db, store, sessions } = setup();
    try {
      const ask = (id: string, parentId: string | null) =>
        store.openMatter({
          id,
          projectId: null,
          goalId: null,
          sessionId: caller.sessionId!,
          originMessageId: `${id}-origin`,
          title: id,
          sourcePlan: null,
          request: id,
          createdAt: 1,
          parentId,
        });
      const draft = (title: string, dependsOn?: string[]) => ({
        title,
        doneWhen: 'Result verified',
        check: null,
        instruction: `Do ${title}.`,
        named: null,
        ...(dependsOn ? { dependsOn } : {}),
      });
      ask('parent', null);
      ask('child', 'parent');
      const first = store.addTodo('first', 'parent', draft('A'), 2);
      store.updateTodo(first, { state: 'done', evidence: 'Done.', startedAt: 3, finishedAt: 4 }, 4);
      const failed = store.addTodo('child-step', 'child', draft('X'), 2, 'synthetic/child');
      store.updateTodo(
        failed,
        { state: 'blocked', blockedBy: 'failure', blockedReason: 'Worker failed.' },
        5
      );
      store.settleMatter(store.getMatter('child')!, 'done', 'Done.', 6);
      const waiting = store.addTodo('waiting', 'parent', draft('B', [failed.id]), 7);
      sessions.create(waiting.id, { verb: 'send', ref: { adapter: 'hyperneo', id: 'w' } });
      expect(sessions.queueFacts().candidates.map((item) => item.id)).not.toContain(waiting.id);
    } finally {
      db.close();
    }
  });

  test('a repeated plan approves a recorded step that still waits, without starting it', async () => {
    const { db, store, invoke, step } = setup();
    try {
      const plan = { title: 'Plan', sourcePlan: null, request: 'Plan' };
      const work = {
        instruction: 'Do it.',
        target: { verb: 'send', ref: { adapter: 'hyperneo', id: 'w' } },
      };
      const opened = await invoke('neo.matter.propose', {
        ...plan,
        todos: [
          { ...step('A'), ...work },
          { ...step('B', [0]), ...work },
        ],
      });
      const again = await invoke('neo.matter.propose', {
        ...plan,
        todos: [
          { ...step('A'), ...work },
          { ...step('B', [0]), ...work, start: true },
        ],
      });
      expect(again).toMatchObject({ ok: true });
      expect(store.getTodo(opened.todos[1].id)).toMatchObject({ state: 'todo', startedAt: null });
      expect(store.getTodo(opened.todos[1].id)?.approvedAt).not.toBeNull();
    } finally {
      db.close();
    }
  });

  test('a repeated plan may start a step whose index points at a recorded, finished step', async () => {
    const { db, store, invoke, step } = setup();
    try {
      const plan = { title: 'Plan', sourcePlan: null, request: 'Plan' };
      const opened = await invoke('neo.matter.propose', { ...plan, todos: [step('A')] });
      const now = Date.now();
      store.updateTodo(
        store.getTodo(opened.todos[0].id)!,
        { state: 'done', evidence: 'Done.', finishedAt: now },
        now
      );
      const again = await invoke('neo.matter.propose', {
        ...plan,
        todos: [
          step('A'),
          {
            ...step('B', [0]),
            instruction: 'Do B.',
            target: { verb: 'send', ref: { adapter: 'hyperneo', id: 'w' } },
            start: true,
          },
        ],
      });
      expect(again.ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test('what a started todo waits for cannot change under its running worker', async () => {
    const { db, store, invoke, step } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Plan',
        request: 'Plan',
        todos: [step('A'), step('B', [])],
      });
      const [a, b] = opened.todos;
      store.updateTodo(store.getTodo(b.id)!, { state: 'doing', startedAt: 5 }, 5);
      expect(await invoke('neo.todo.edit', { todoId: b.id, after: [a.id] })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('already_started'),
      });
      expect(store.getTodo(b.id)?.dependsOn).toEqual([]);
    } finally {
      db.close();
    }
  });
});
