import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { decidePlanBreakdown } from '../../../../src/lib/neo/plan-breakdown.ts';
import { planNeoTodoEdit } from '../../../../src/lib/neo/todo-operations.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { neoTodoMutations } from '../../../../src/storage/repositories/neo-todo-mutation-commit.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { recordTodoRole } from '../../../../src/storage/repositories/work-started-sessions-worker.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const ref = { adapter: 'hyperneo' as const, id: 'worker' };
const clean = { ok: true, value: { state: 'clean' } };
const dirty = {
  ok: true,
  value: { state: 'leftovers', paths: ['notes.txt', 'scratch.log'], count: 2 },
};

describe('worker folder done gate', () => {
  let db: Database;
  let store: NeoAskTodoRepository;
  let sessions: NeoTodoSessionRepository;
  let runner: ReturnType<typeof createNeoTodoRunner>;
  let folder: unknown;
  let duringRead: () => unknown;
  let passes: boolean;
  let judged: boolean;
  let sends: string[];

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    createCodingPackTables(db);
    store = new NeoAskTodoRepository(db);
    sessions = new NeoTodoSessionRepository(db);
    folder = dirty;
    duringRead = () => {};
    passes = true;
    judged = false;
    sends = [];
    store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Work',
      request: 'Do it',
      createdAt: 1,
    });
    const pack = (): NeoPack => ({
      id: 'synthetic',
      describe: 'Synthetic facts',
      instructions: () => null,
      ...(judged
        ? {
            readFacts: async () => null,
            judge: () =>
              passes
                ? { state: 'done' as const, evidence: 'Merged' }
                : { state: 'no_opinion' as const },
          }
        : {}),
      todos: {
        schema: () => {},
        check: async () => ({ done: passes, evidence: passes ? 'Merged' : null }),
        statusLine: () => null,
      },
    });
    runner = createNeoTodoRunner({
      limits: () => ({ running: 9, perGroup: 9 }),
      write: gatewayFor(db).run.bind(gatewayFor(db)),
      store,
      sessions,
      packs: () => [pack()],
      invoke: async (_caller, name, input) => {
        if (name === 'work.folder.status') {
          await duringRead();
          return { kind: 'completed', value: folder };
        }
        if (name === 'work.send') {
          sends.push(String(input.message));
          return { kind: 'completed', value: { ok: true, value: { delivered: true } } };
        }
        return {
          kind: 'completed',
          value: { ok: true, value: { status: 'done', lastActivityAt: 1 } },
        };
      },
      tell: async () => {},
      attend: async () => {},
      changed: () => {},
    });
  });
  afterEach(() => db.close());

  const add = (check: NeoTodo['check'], worker = true) => {
    const todo = store.addTodo(
      'todo',
      'ask',
      {
        approvedAt: 1,
        title: 'Ship it',
        doneWhen: 'Merged',
        check,
        instruction: 'Build',
        named: null,
      },
      1
    );
    sessions.create(todo.id, {
      verb: 'start',
      adapter: 'hyperneo',
      place: { machine: 'synthetic', name: 'app', folder: '/synthetic' },
    });
    if (worker) sessions.bind(todo.id, ref, 2);
    return store.updateTodo(todo, { state: 'doing', startedAt: 2 }, 2);
  };
  const checked = { pack: 'synthetic', kind: 'met', params: {} };
  const todo = () => store.getTodo('todo')!;
  const sweep = () =>
    runner.refresh((message, error) => {
      throw new Error(message, { cause: error });
    });
  const finish = () =>
    runner.recompute(todo(), { state: 'done', finishedAt: 3, evidence: 'Checked by hand' });

  test.each([true, false])(
    'a passing check (judged: %s) with leftovers blocks, tells the worker once, then finishes',
    async (byJudgement) => {
      judged = byJudgement;
      add(checked);
      await sweep();
      expect(todo()).toMatchObject({
        state: 'blocked',
        blockedBy: 'worktree',
        blockedReason: 'worktree_dirty: 2 files left: notes.txt, scratch.log',
        finishedAt: null,
        evidence: 'Merged',
      });
      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain('notes.txt, scratch.log');
      await sweep();
      await sweep();
      expect(todo().blockedBy).toBe('worktree');
      expect(sends).toHaveLength(1);
      folder = clean;
      await sweep();
      expect(todo()).toMatchObject({ state: 'done', blockedBy: null, evidence: 'Merged' });
    }
  );

  test('a todo without a check finishes on the next sweep with the evidence it had', async () => {
    add(null);
    await finish();
    expect(todo()).toMatchObject({ state: 'blocked', blockedBy: 'worktree' });
    await sweep();
    expect(todo().blockedBy).toBe('worktree');
    folder = clean;
    await sweep();
    expect(todo()).toMatchObject({ state: 'done', evidence: 'Checked by hand' });
    expect(sends).toHaveLength(1);
  });

  test.each([null, checked])(
    'a closed todo whose worker did the work finishes without asking it what remains (check: %s)',
    async (check) => {
      add(check);
      recordTodoRole(db, 'todo', 'do', ref);
      await gatewayFor(db).run(neoTodoMutations, {
        input: { kind: 'done', todoId: 'todo', reason: 'Finished' },
        folder: dirty.value as { state: 'leftovers'; paths: string[]; count: number },
        now: 5,
      });
      await sweep();
      expect(todo()).toMatchObject({ state: 'blocked', blockedBy: 'worktree' });
      folder = clean;
      await sweep();
      expect(todo()).toMatchObject({ state: 'done', blockedBy: null });
      expect(sends).toEqual([]);
    }
  );

  test.each([clean, dirty])(
    'work sent to the worker during the folder read is not overwritten by the earlier check',
    async (value) => {
      folder = value;
      add(checked);
      duringRead = async () => {
        duringRead = () => {};
        passes = false;
        await runner.proceed('todo', 'Also rename the flag.');
      };
      await sweep();
      expect(todo()).toMatchObject({ state: 'doing', blockedBy: null, evidence: null });
      expect(sends).toHaveLength(1);
      passes = true;
      folder = clean;
      await sweep();
      expect(todo()).toMatchObject({ state: 'done', evidence: 'Merged' });
    }
  );

  test('finish paths that overlap during the folder read tell the worker once', async () => {
    add(null);
    await Promise.all([finish(), finish()]);
    expect(todo()).toMatchObject({ state: 'blocked', blockedBy: 'worktree' });
    expect(sends).toHaveLength(1);
  });

  test('a close that lands after the sweep blocked the todo has no one left to tell', async () => {
    add(null);
    const close = () =>
      gatewayFor(db).run(neoTodoMutations, {
        input: { kind: 'done', todoId: 'todo', reason: 'Finished' },
        folder: dirty.value as { state: 'leftovers'; paths: string[]; count: number },
        now: 5,
      });
    await finish();
    const late = await close();
    expect(late).toMatchObject({ ok: true, todo: { blockedBy: 'worktree' } });
    expect(late).not.toHaveProperty('leftovers');
    store.updateTodo(todo(), { state: 'doing' }, 6);
    expect(await close()).toMatchObject({ leftovers: expect.stringContaining('notes.txt') });
  });

  test('a check that stopped passing takes over once the folder is clean', async () => {
    add(checked);
    await sweep();
    passes = false;
    await sweep();
    expect(todo().blockedBy).toBe('worktree');
    folder = clean;
    await sweep();
    expect(todo()).toMatchObject({ state: 'blocked', blockedBy: 'check' });
  });

  test.each([
    [{ ok: false, reason: 'unreachable', detail: 'other is offline' }, 'other is offline'],
    [{ unexpected: true }, 'unusable'],
  ])('a status that cannot be read blocks and is not sent to the worker', async (value, text) => {
    folder = value;
    add(null);
    await finish();
    expect(todo()).toMatchObject({ state: 'blocked', blockedBy: 'worktree' });
    expect(todo().blockedReason).toMatch(/^worktree_unreadable: /);
    expect(todo().blockedReason).toContain(text);
    expect(sends).toEqual([]);
    folder = dirty;
    await sweep();
    expect(todo().blockedReason).toMatch(/^worktree_dirty: /);
    expect(sends).toHaveLength(1);
  });

  test.each(['clean', 'gone', 'not_git', 'not_owned'])('a %s folder finishes', async (state) => {
    folder = { ok: true, value: { state } };
    add(null);
    expect((await finish()).state).toBe('done');
  });

  test('a todo with no worker finishes without a folder read', async () => {
    folder = null;
    add(null, false);
    expect((await finish()).state).toBe('done');
  });

  test('a human or Neo closing the todo passes the same gate', async () => {
    add(null);
    const close = (value: { state: 'clean' } | { state: 'leftovers'; paths: string[]; count: 1 }) =>
      gatewayFor(db).run(neoTodoMutations, {
        input: { kind: 'done', todoId: 'todo', reason: 'Finished' },
        folder: value,
        now: 5,
      });
    expect(await close({ state: 'leftovers', paths: ['a.txt'], count: 1 })).toMatchObject({
      ok: true,
      todo: { state: 'blocked', blockedBy: 'worktree', evidence: 'Finished' },
    });
    expect(await close({ state: 'clean' })).toMatchObject({ ok: true, todo: { state: 'done' } });
  });

  test('Neo giving the worker more work puts the todo back in progress', async () => {
    add(null);
    await finish();
    await runner.proceed('todo', 'Also rename the flag.');
    expect(todo()).toMatchObject({ state: 'doing', blockedBy: null });
  });

  test('a breakdown job waiting on its folder is not dropped as obsolete', () => {
    const job = { ...add(null), state: 'blocked' as const, blockedBy: 'worktree' as const };
    expect(decidePlanBreakdown(null, [job]).remove).toEqual([]);
    expect(decidePlanBreakdown(null, [{ ...job, blockedBy: 'worker' }]).remove).toHaveLength(1);
  });

  test('restoring a removed todo cannot also finish it', () => {
    const removed = { ...add(null), state: 'removed' as const };
    const restore = {
      todoId: 'todo',
      instruction: 'Build it again',
      target: { verb: 'start' as const, adapter: 'hyperneo' },
    };
    expect(planNeoTodoEdit(removed, restore)).toMatchObject({
      value: { patch: { state: 'todo' } },
    });
    expect(
      planNeoTodoEdit(removed, { ...restore, done: 'met', evidence: 'Already there' })
    ).toMatchObject({ reason: { reason: expect.stringMatching(/^restore_with_done:/) } });
  });
});
