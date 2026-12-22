import { approveMatter } from '../../helpers/approved-matter.ts';
import { withTodoOperationWork } from '../../helpers/todo-work.ts';
import { existingTodoTarget } from '../../helpers/todo-check-packs.ts';
import { createCoreTodoPack } from '../../../../src/lib/neo/core-todo-checks.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoWorkPr } from '@hyperneo/shared/types/neo-snapshot';
import {
  CodingTodoPrRepository,
  createCodingTodoPack,
} from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract.ts';
import {
  NEO_TODO_CHECK_ALREADY_MET,
  readNeoTodoCompletion,
  requireNeoTodoCheckUnmet,
  requireNeoTodoMayFinish,
} from '../../../../src/lib/neo/todo-completion.ts';
import { wireNeoTodoMutations } from '../../../../src/lib/neo/todo-mutation-operation.ts';
import { createNeoTodoOperations } from '../../../../src/lib/neo/todo-operations.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { runMigration396 } from '../../../../src/storage/schema/m396-neo-todo-pr-merged-check.ts';
import { runMigration458 } from '../../../../src/storage/schema/m458-neo-todo-closed-unverified.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const owner: OperationCaller = { source: 'mcp', sessionId: 'neo', role: 'neo' };
const url = (n: number) => `https://github.com/lsm/HyperNeo/pull/${n}`;

function setup(
  stop: () => Promise<string | null> = async () => null,
  judged = false,
  more: (db: Database) => NeoPack[] = () => []
) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db);
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  approveMatter(
    store,
    store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: 'm1',
      title: 'Two PRs',
      sourcePlan: null,
      request: 'Land both PRs',
      createdAt: 1,
    })
  );
  const states = new Map<number, NeoWorkPr['state']>([
    [1, 'MERGED'],
    [2, 'OPEN'],
  ]);
  const read = async (urls: readonly string[]): Promise<NeoWorkPr[]> =>
    urls.map((item) => {
      const n = Number(item.split('/').pop());
      return {
        url: item,
        state: states.get(n) ?? 'OPEN',
        checks: 'passing',
        review: 'none',
        head: 'a'.repeat(40),
      };
    });
  const repo = new CodingTodoPrRepository(db);
  const todos = createCodingTodoPack(repo, read);
  const coding: NeoPack & { todos: typeof todos } = {
    id: 'coding',
    describe: 'coding',
    instructions: () => null,
    todos,
    ...(judged ? { readFacts: todos.readFacts, judge: todos.judge } : {}),
  };
  coding.todos.schema(db);
  const extra = more(db);
  const told: string[] = [];
  const runner = createNeoTodoRunner({
    limits: () => ({ running: 99, perGroup: 99 }),
    write: gatewayFor(db).run.bind(gatewayFor(db)),
    store,
    sessions,
    invoke: async () => ({ kind: 'completed', value: null }) as never,
    packs: () => [coding, ...extra],
    tell: async () => {},
    attend: async (event) => {
      told.push(String(event.facts.text));
    },
    changed: () => {},
  });
  const controls = {
    readWorkerStatus: async () => null,
    resolveTarget: existingTodoTarget,
    recompute: runner.recompute,
    advance: async () => {},
    proceed: async () => ({ ok: false as const, reason: 'no session' }),
    retry: async () => ({ ok: false as const, reason: 'not failed' }),
    stop,
  };
  const packs = () => [coding, ...extra];
  const ops = Object.fromEntries(
    createNeoTodoOperations(store, sessions, controls, packs, () => null).map((op) => [op.name, op])
  );
  const gateway = gatewayFor(db);
  const registry = createOperationRegistry(
    wireNeoTodoMutations(
      (writeHold) =>
        createNeoTodoOperations(
          store,
          sessions,
          controls,
          packs,
          () => null,
          undefined,
          undefined,
          writeHold
        ),
      {
        gateway,
        write: gateway.run.bind(gateway),
        packs,
        artifact: () => null,
        stop,
        userFolder: '/synthetic',
        resolveTarget: existingTodoTarget,
        advance: async () => {},
        changed: () => {},
        project: async (todos) => [...todos],
      }
    )
  );
  const wired = async (name: string, input: unknown) => {
    const outcome = await invokeOperation(registry, name, input as Record<string, unknown>, owner);
    return outcome.kind === 'completed' ? outcome.value : outcome;
  };
  const call = async (name: string, input: unknown) =>
    (await ops[name].execute(
      ops[name].inputSchema.parse(withTodoOperationWork(name, input)),
      owner
    )) as { ok: true; todo: NeoTodo } | { ok: false; reason: string };
  return { db, store, states, runner, call, wired, told, coding, repo };
}

describe('one completion rule for Neo todos', () => {
  test('upgrading preserves existing todos, dependent rows and indexes', () => {
    const db = new Database(':memory:');
    db.exec(`PRAGMA foreign_keys = ON;
      CREATE TABLE neo_todos (id TEXT PRIMARY KEY, state TEXT CHECK (state IN ('todo', 'doing', 'blocked', 'done', 'failed', 'removed')));
      CREATE TABLE links (todo_id TEXT REFERENCES neo_todos(id));
      CREATE INDEX todo_state ON neo_todos(state);
      INSERT INTO neo_todos VALUES ('existing', 'doing');
      INSERT INTO links VALUES ('existing');`);
    runMigration458(db);
    runMigration458(db);
    expect(db.prepare('SELECT * FROM neo_todos').get()).toEqual({ id: 'existing', state: 'doing' });
    db.exec("UPDATE neo_todos SET state = 'closed_unverified'");
    expect(db.prepare('SELECT todo_id FROM links').get()).toEqual({ todo_id: 'existing' });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'todo_state'").get()).toEqual({
      name: 'todo_state',
    });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  });

  test.each([false, true])(
    'a done request on an unmet check blocks the todo until the check passes (judged: %p)',
    async (judged) => {
      const { db, store, states, runner, call } = setup(undefined, judged);
      db.prepare(
        `INSERT INTO neo_todos (id, matter_id, position, title, done_when, check_json, state, started_at, created_at, updated_at)
       VALUES ('t', 'ask', 0, 'Land both', 'Both merged', ?, 'doing', 1, 1, 1)`
      ).run(
        JSON.stringify({ pack: 'coding', kind: 'pr_opened', params: { urls: [url(1), url(2)] } })
      );
      runMigration396(db);
      expect(store.getTodo('t')?.check?.kind).toBe('pr_merged');
      const blocked = {
        state: 'blocked',
        blockedBy: 'check',
        blockedReason: 'check_unmet: "Both merged" has not passed.',
        finishedAt: null,
      };

      expect(
        await call('neo.todo.edit', { todoId: 't', done: 'met', evidence: 'Both opened' })
      ).toMatchObject({ ok: true, todo: blocked });
      await runner.checkNow(['t'], () => {});
      expect(store.getTodo('t')).toMatchObject(blocked);
      expect(await call('neo.todo.edit', { todoId: 't', title: 'Land both PRs' })).toMatchObject({
        ok: true,
        todo: { ...blocked, title: 'Land both PRs' },
      });

      states.set(2, 'MERGED');
      await runner.checkNow(['t'], () => {});
      expect(store.getTodo('t')).toMatchObject({
        state: 'done',
        blockedBy: null,
        evidence: '#1 #2 merged',
      });
      db.close();
    }
  );

  test('a required PR closed unmerged with no replacement blocks the todo for Neo to redo or drop', async () => {
    const { db, store, states, runner, call } = setup();
    const todo = store.addTodo(
      't',
      'ask',
      {
        title: 'Land both',
        doneWhen: 'Both merged',
        check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url(1), url(2)] } },
        instruction: null,
        named: null,
      },
      1
    );
    store.updateTodo(todo, { startedAt: 1 }, 1);
    states.set(2, 'CLOSED');
    const reason = '#2 closed without merging and no pull request replaced it';
    expect(
      await call('neo.todo.edit', { todoId: todo.id, done: 'reported', evidence: 'done' })
    ).toEqual({
      ok: true,
      todo: expect.objectContaining({
        state: 'blocked',
        blockedBy: 'check',
        blockedReason: `check_failed: ${reason}`,
      }),
    });
    await runner.checkNow([todo.id], () => {});
    expect(store.getTodo(todo.id)).toMatchObject({
      state: 'blocked',
      blockedBy: 'failure',
      blockedReason: reason,
    });
    db.close();
  });

  test('a todo without a pack rule stays blocked until Neo gives it a check', async () => {
    const { db, store, call, coding } = setup();
    const todo = store.addTodo(
      't',
      'ask',
      { title: 'Deploy', doneWhen: 'Running', check: null, instruction: null, named: null },
      1
    );
    store.updateTodo(todo, { startedAt: 1 }, 1);
    expect(await readNeoTodoCompletion([coding], todo)).toBeNull();
    expect(requireNeoTodoMayFinish({ todo }, null)).toEqual({ value: { todo } });
    expect(
      await call('neo.todo.edit', { todoId: todo.id, done: 'reported', evidence: 'Running' })
    ).toMatchObject({
      ok: true,
      todo: {
        state: 'blocked',
        blockedBy: 'check',
        blockedReason: 'check_unmet: outcome has not passed.',
      },
    });
    db.close();
  });

  test('the core todo modules import nothing from the coding pack', () => {
    for (const file of ['todo-completion.ts', 'todo-operations.ts', 'todo-runner.ts']) {
      const source = readFileSync(
        new URL(`../../../../src/lib/neo/${file}`, import.meta.url),
        'utf8'
      );
      const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
      expect(imports.length).toBeGreaterThan(0);
      expect(imports.filter((path) => path.includes('packs/coding'))).toEqual([]);
    }
  });
});

describe('coding todo PR ownership through add and edit', () => {
  test('refuses add and edit of a merge check with no PR or worker', async () => {
    const { db, store, call } = setup();
    try {
      const check = { pack: 'coding', kind: 'pr_merged', params: {} };
      const original = store.addTodo(
        'check-only',
        'ask',
        { title: 'Check only', doneWhen: 'Observed', check: null, instruction: null, named: null },
        1
      );
      await expect(
        call('neo.todo.add', { plan: false, after: [], askId: 'ask', title: 'Unknown PR', check })
      ).rejects.toThrow('work_missing');
      expect(await call('neo.todo.edit', { todoId: original.id, check })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('pr_merged_needs_urls:'),
      });
      expect(store.listTodos('ask')).toEqual([original]);
    } finally {
      db.close();
    }
  });

  test('URL-free merge checks can use newly assigned or bound work', async () => {
    const { db, store, call } = setup();
    try {
      const check = { pack: 'coding', kind: 'pr_merged', params: {} };
      const base = { plan: false, after: [], askId: 'ask', check };
      const work = {
        instruction: 'Open and land a PR',
        target: { verb: 'start', adapter: 'hyperneo' },
      };
      const bound = await call('neo.todo.add', {
        ...base,
        title: 'Continue running work',
        instruction: 'Do the step.',
        target: { verb: 'bind', ref: { adapter: 'hyperneo', id: 'running-worker' } },
      });
      expect(bound).toMatchObject({
        ok: true,
        todo: { instruction: 'Do the step.', state: 'doing' },
      });
      if (!bound.ok) throw new Error(bound.reason);
      expect(await call('neo.todo.edit', { todoId: bound.todo.id, check })).toMatchObject({
        ok: true,
      });
      expect(await call('neo.todo.add', { ...base, ...work, title: 'Open a PR' })).toMatchObject({
        ok: true,
        todo: { check, instruction: work.instruction },
      });
      const original = store.addTodo(
        'assignable',
        'ask',
        { title: 'Assignable', doneWhen: 'Observed', check: null, instruction: null, named: null },
        1
      );
      expect(await call('neo.todo.edit', { todoId: original.id, check, ...work })).toMatchObject({
        ok: true,
        todo: { check, instruction: work.instruction },
      });
    } finally {
      db.close();
    }
  });

  const draft = (urls: string[] = []) => ({
    title: 'Original fix',
    doneWhen: 'Merged',
    check: { pack: 'coding', kind: 'pr_merged', params: { urls } },
    instruction: 'Land the fix',
    named: null,
  });
  test('recovers the merged revision without releasing its unsigned implementation steps', async () => {
    const { db, store, wired, coding } = setup(undefined, true);
    try {
      const plan = store.addTodo('plan', 'ask', { ...draft(), plan: true }, 1);
      const step = store.addTodo('step', 'ask', { ...draft([url(2)]), dependsOn: [plan.id] }, 2);
      expect(await wired('neo.todo.edit', { todoId: plan.id, addUrls: [url(1)] })).toMatchObject({
        ok: true,
        todo: { check: { params: { urls: [url(1).toLowerCase()] } } },
      });
      const edited = store.getTodo(plan.id)!;
      await coding.todos.readFacts(edited);
      expect(store.planFacts(edited)).toMatchObject({
        merged: true,
        managed: false,
        subject: { revision: 'a'.repeat(40) },
      });
      expect(await wired('neo.todo.done', { todoId: plan.id })).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/^plan_check_missing:/),
      });
      expect(store.getTodo(plan.id)?.state).toBe('todo');
      expect(store.getTodo(step.id)?.dependsOn).toEqual([plan.id]);
    } finally {
      db.close();
    }
  });

  test('does not fail an unsigned plan with a merged design and another open revision', async () => {
    const { db, store, runner, repo } = setup(undefined, true);
    try {
      const plan = store.addTodo('plan', 'ask', { ...draft([url(1)]), plan: true }, 1);
      store.addTodo('step', 'ask', { ...draft(), dependsOn: [plan.id] }, 2);
      repo.record(
        plan.id,
        [
          { url: url(1), state: 'MERGED', checks: 'passing', review: 'none', head: 'a'.repeat(40) },
          { url: url(2), state: 'OPEN', checks: 'passing', review: 'none', head: 'b'.repeat(40) },
        ],
        3
      );
      const result = await runner.recompute(plan, {}, 4, {
        state: 'done',
        evidence: '#1 merged',
        completesStandalonePlan: true,
      });
      expect(result.state).not.toBe('done');
      expect(store.getTodo(plan.id)?.blockedBy).not.toBe('failure');
    } finally {
      db.close();
    }
  });

  test('rejects adding an open PR and completing the plan in one edit', async () => {
    const { db, store, wired } = setup(undefined, true);
    try {
      const plan = store.addTodo('plan', 'ask', { ...draft([url(1)]), plan: true }, 1);
      expect(
        await wired('neo.todo.edit', {
          todoId: plan.id,
          addUrls: [url(2)],
          done: 'met',
          evidence: 'The original PR merged',
        })
      ).toMatchObject({ ok: false, reason: expect.stringMatching(/^plan_check_edit_with_done:/) });
      expect(store.getTodo(plan.id)).toMatchObject({ state: 'todo', check: plan.check });
    } finally {
      db.close();
    }
  });

  test('keeps the plan gated while a design PR is still open', async () => {
    const { db, store, wired } = setup(undefined, true);
    try {
      const plan = store.addTodo('plan', 'ask', { ...draft([url(1), url(2)]), plan: true }, 1);
      store.addTodo('step', 'ask', { ...draft(), dependsOn: [plan.id] }, 2);
      expect(await wired('neo.todo.done', { todoId: plan.id })).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/^plan_check_missing:/),
      });
    } finally {
      db.close();
    }
  });
  test('refuses a duplicate of a live PR on the same ask', async () => {
    const { db, store, call } = setup();
    try {
      store.addTodo('original', 'ask', draft([url(2)]), 1);
      const result = await call('neo.todo.add', {
        plan: false,
        after: [],
        askId: 'ask',
        title: 'Pin PR link',
        instruction: 'Do the step.',
        doneWhen: 'Merged',
        check: {
          pack: 'coding',
          kind: 'pr_merged',
          params: { urls: [url(2).replace('lsm/HyperNeo', 'LSM/HYPERNEO') + '/'] },
        },
      });
      expect(result).toMatchObject({
        ok: false,
        reason: expect.stringMatching(
          /pr_already_tracked:.*Original fix.*core\.evidence.*review comment/
        ),
      });
      expect(store.listTodos('ask')).toHaveLength(1);
    } finally {
      db.close();
    }
  });
  test('editing pins URLs on the original check and the pack closes it only when all merge', async () => {
    const { db, store, call, runner, states } = setup();
    try {
      const original = store.addTodo('original', 'ask', draft(), 1);
      expect(
        await call('neo.todo.edit', { todoId: original.id, addUrls: [url(1), url(2), url(2)] })
      ).toMatchObject({
        ok: true,
        todo: {
          check: { params: { urls: [url(1).toLowerCase(), url(2).toLowerCase()] } },
          doneWhen: 'lsm/hyperneo#1, lsm/hyperneo#2 merged',
        },
      });
      await runner.checkNow([original.id], () => {});
      expect(store.getTodo(original.id)?.state).not.toBe('done');
      states.set(2, 'MERGED');
      await runner.checkNow([original.id], () => {});
      expect(store.getTodo(original.id)).toMatchObject({ state: 'done', evidence: '#1 #2 merged' });
    } finally {
      db.close();
    }
  });
  test('refuses adding URLs owned by another live merge todo', async () => {
    const { db, store, call } = setup();
    try {
      store.addTodo('owner', 'ask', { ...draft([url(2)]), title: 'Existing owner' }, 1);
      const target = store.addTodo('target', 'ask', draft([url(1)]), 2);
      expect(await call('neo.todo.edit', { todoId: target.id, addUrls: [url(2)] })).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/pr_already_tracked:.*owner.*core\.evidence/),
      });
      expect(store.getTodo(target.id)?.check?.params.urls).toEqual([url(1)]);
    } finally {
      db.close();
    }
  });
  test.each(['done', 'removed'] as const)('a %s todo does not reserve the PR', async (state) => {
    const { db, store, call } = setup();
    try {
      const old = store.addTodo('old', 'ask', draft([url(2)]), 1);
      const now = Date.now();
      store.updateTodo(old, { state, finishedAt: now }, now);
      expect(
        await call('neo.todo.add', {
          plan: false,
          after: state === 'done' ? ['old'] : [],
          askId: 'ask',
          ...draft([url(2)]),
          instruction: 'Land it.',
        })
      ).toMatchObject({
        ok: true,
      });
    } finally {
      db.close();
    }
  });
  test('concurrent URL additions to the same todo preserve every required PR', async () => {
    const { db, store, call, runner, states } = setup();
    try {
      store.addTodo('same', 'ask', draft([url(1)]), 1);
      const results = await Promise.all([
        call('neo.todo.edit', {
          todoId: 'same',
          addUrls: [url(1)],
          done: 'met',
          evidence: 'First merged',
        }),
        call('neo.todo.edit', { todoId: 'same', addUrls: [url(2)] }),
      ]);
      expect(results[1].ok).toBe(true);
      expect(results[0]).toMatchObject({
        ok: false,
        reason: expect.stringContaining('todo_changed'),
      });
      expect(store.getTodo('same')?.check?.params.urls).toEqual([
        url(1).toLowerCase(),
        url(2).toLowerCase(),
      ]);
      await runner.checkNow(['same'], () => {});
      expect(store.getTodo('same')?.state).not.toBe('done');
      states.set(2, 'MERGED');
      await runner.checkNow(['same'], () => {});
      expect(store.getTodo('same')).toMatchObject({ state: 'done', evidence: '#1 #2 merged' });
    } finally {
      db.close();
    }
  });
  test.each(['edit', 'sweep'] as const)(
    'an overlapping %s completion cannot ignore a newly pinned PR',
    async (path) => {
      const { db, store, call, runner, states } = setup();
      try {
        store.addTodo('same', 'ask', draft([url(1)]), 1);
        const pending =
          path === 'sweep'
            ? runner.checkNow(['same'], () => {})
            : call('neo.todo.edit', { todoId: 'same', done: 'met', evidence: 'First merged' });
        expect(await call('neo.todo.edit', { todoId: 'same', addUrls: [url(2)] })).toMatchObject({
          ok: true,
        });
        await pending;
        expect(store.getTodo('same')?.state).not.toBe('done');
        expect(store.getTodo('same')?.check?.params.urls).toEqual([
          url(1).toLowerCase(),
          url(2).toLowerCase(),
        ]);
        await runner.checkNow(['same'], () => {});
        expect(store.getTodo('same')?.state).not.toBe('done');
        states.set(2, 'MERGED');
        await runner.checkNow(['same'], () => {});
        expect(store.getTodo('same')).toMatchObject({ state: 'done', evidence: '#1 #2 merged' });
      } finally {
        db.close();
      }
    }
  );
  test.each(['neo.todo.remove'])(
    '%s retains a concurrent report and applies the requested state',
    async (name) => {
      const h = setup(async () => {
        const current = h.store.getTodo('same')!;
        h.store.updateTodo(
          current,
          { report: 'New report while stopping 🦊' },
          current.updatedAt + 1
        );
        return null;
      });
      try {
        h.store.addTodo('same', 'ask', draft([url(1)]), 1);
        expect(await h.call(name, { todoId: 'same', reason: 'Requested change' })).toMatchObject({
          ok: true,
          todo: {
            state: 'removed',
            report: 'New report while stopping 🦊',
          },
        });
      } finally {
        h.db.close();
      }
    }
  );

  test('completion edit retains a report written during its fact read', async () => {
    const h = setup();
    try {
      h.store.addTodo('same', 'ask', draft([url(1)]), 1);
      const check = h.coding.todos.check;
      h.coding.todos.check = async (todo) => {
        const result = await check(todo);
        const current = h.store.getTodo(todo.id)!;
        h.store.updateTodo(
          current,
          { report: 'Concurrent fact-read report' },
          current.updatedAt + 1
        );
        return result;
      };
      expect(
        await h.call('neo.todo.edit', { todoId: 'same', done: 'met', evidence: 'Merged' })
      ).toMatchObject({
        ok: true,
        todo: { state: 'done', report: 'Concurrent fact-read report' },
      });
    } finally {
      h.db.close();
    }
  });

  test('URL ownership is scoped to the ask', async () => {
    const { db, store, call } = setup();
    try {
      store.addTodo('old', 'ask', draft([url(2)]), 1);
      approveMatter(
        store,
        store.openMatter({
          id: 'other',
          projectId: null,
          sessionId: 'neo',
          originMessageId: null,
          title: 'Other',
          sourcePlan: null,
          request: 'Other',
          createdAt: 2,
        })
      );
      expect(
        await call('neo.todo.add', {
          plan: false,
          after: [],
          askId: 'other',
          ...draft([url(2)]),
          instruction: 'Land it.',
        })
      ).toMatchObject({
        ok: true,
      });
    } finally {
      db.close();
    }
  });
  test('add and edit refuse invalid PR URLs without changing the check', async () => {
    const { db, store, call } = setup();
    try {
      const original = store.addTodo('original', 'ask', draft([url(1)]), 1);
      expect(
        await call('neo.todo.add', {
          plan: false,
          after: [],
          askId: 'ask',
          ...draft(['https://example.com/not-a-pr']),
          instruction: 'Land it.',
        })
      ).toMatchObject({ ok: false });
      expect(
        await call('neo.todo.edit', {
          todoId: original.id,
          addUrls: ['https://example.com/not-a-pr'],
        })
      ).toMatchObject({ ok: false });
      expect(store.getTodo(original.id)?.check?.params.urls).toEqual([url(1)]);
    } finally {
      db.close();
    }
  });
});

describe('a todo check that already holds', () => {
  const merged = (urls: string[]) => ({ pack: 'coding', kind: 'pr_merged', params: { urls } });

  test('add refuses a check that already passes and accepts one that does not', async () => {
    const { db, store, call } = setup();
    try {
      const base = { plan: false, after: [], askId: 'ask', instruction: 'Switch the pool' };
      expect(
        await call('neo.todo.add', { ...base, title: 'Switch', check: merged([url(1)]) })
      ).toEqual({ ok: false, reason: NEO_TODO_CHECK_ALREADY_MET });
      expect(store.listTodos('ask')).toEqual([]);
      expect(
        await call('neo.todo.add', { ...base, title: 'Switch', check: merged([url(2)]) })
      ).toMatchObject({ ok: true, todo: { state: 'todo' } });
    } finally {
      db.close();
    }
  });

  test('edit refuses a passing check on an unstarted todo but not on a started one', async () => {
    const { db, store, wired } = setup();
    try {
      const draft = {
        title: 'Switch',
        doneWhen: 'Merged',
        check: merged([url(2)]),
        instruction: 'Switch the pool',
        named: null,
      };
      const waiting = store.addTodo('waiting', 'ask', draft, 1);
      expect(await wired('neo.todo.edit', { todoId: waiting.id, check: merged([url(1)]) })).toEqual(
        {
          ok: false,
          reason: NEO_TODO_CHECK_ALREADY_MET,
        }
      );
      expect(store.getTodo(waiting.id)?.check).toEqual(merged([url(2)]));
      const started = store.addTodo('started', 'ask', draft, 1);
      store.updateTodo(started, { state: 'doing', startedAt: 2 }, 2);
      expect(
        await wired('neo.todo.edit', { todoId: started.id, check: merged([url(1)]) })
      ).toMatchObject({ ok: true });
    } finally {
      db.close();
    }
  });

  test('add refuses a human confirmation the human already gave on this ask', async () => {
    const { db, store, call } = setup(undefined, false, (db) => [
      createCoreTodoPack(db, async () => false),
    ]);
    try {
      const card = store.askQuestion(
        'card',
        'ask',
        {
          text: 'Go ahead?',
          kind: 'yesno',
          options: null,
          multiple: false,
          noLabel: 'No',
          yesLabel: 'Yes',
        },
        1
      );
      store.answerQuestion(card, 'yes', 'button', 2);
      expect(
        await call('neo.todo.add', {
          plan: false,
          after: [],
          askId: 'ask',
          title: 'Apply',
          instruction: 'Apply the approved change',
          check: { pack: 'core', kind: 'human_confirmed', params: { questionId: card.id } },
        })
      ).toEqual({ ok: false, reason: NEO_TODO_CHECK_ALREADY_MET });
    } finally {
      db.close();
    }
  });

  test('a failed or unmet check result does not refuse', () => {
    const draft = { title: 'Switch' };
    expect(requireNeoTodoCheckUnmet(draft, null)).toEqual({ value: draft });
    expect(requireNeoTodoCheckUnmet(draft, { done: false, evidence: null })).toEqual({
      value: draft,
    });
    expect(
      requireNeoTodoCheckUnmet(draft, { done: true, evidence: 'x', failed: 'closed' })
    ).toEqual({ value: draft });
    expect(requireNeoTodoCheckUnmet(draft, { done: true, evidence: 'x' }, 5)).toEqual({
      value: draft,
    });
  });
});

describe('coding todo facts and judgement boundary', () => {
  const add = (h: ReturnType<typeof setup>, kind = 'pr_merged') =>
    h.store.addTodo(
      'facts-todo',
      'ask',
      {
        title: 'Observe both PRs',
        doneWhen: 'Both merged',
        instruction: null,
        named: null,
        check: { pack: 'coding', kind, params: { urls: [url(1), url(2)] } },
      },
      1
    );

  test('a captured verdict needs no further I/O and ignores subsequent upstream changes', async () => {
    const h = setup();
    const todo = add(h);
    h.states.set(2, 'MERGED');
    const facts = await h.coding.todos.readFacts(todo);
    h.states.set(2, 'OPEN');
    h.db.close();
    expect(h.coding.todos.judge(todo, facts)).toEqual({
      state: 'done',
      evidence: '#1 #2 merged',
    });
    expect(h.coding.todos.judge(todo, facts)).toEqual({
      state: 'done',
      evidence: '#1 #2 merged',
    });
  });

  test('reading facts never finishes a todo before its caller applies a decision', async () => {
    const h = setup();
    try {
      const todo = add(h);
      h.states.set(2, 'MERGED');
      const before = h.store.getTodo(todo.id);
      const facts = await h.coding.todos.readFacts(todo);
      expect(h.store.getTodo(todo.id)).toEqual(before);
      expect(h.coding.todos.judge(todo, facts)).toMatchObject({ state: 'done' });
    } finally {
      h.db.close();
    }
  });

  test('incomplete facts cannot certify a merge and the existing check remains unmet', async () => {
    const h = setup();
    try {
      const todo = add(h);
      const pack = createCodingTodoPack(h.repo, async () => [
        { url: url(1), state: 'MERGED', checks: 'passing', review: 'none' },
      ]);
      expect(pack.judge(todo, await pack.readFacts(todo))).toEqual({ state: 'no_opinion' });
      expect(await pack.check(todo)).toEqual({ done: false, evidence: null });
    } finally {
      h.db.close();
    }
  });

  test('replacement grace uses the observation time rather than an implicit clock', () => {
    const h = setup();
    try {
      const todo = add(h);
      const prs: NeoWorkPr[] = [
        { url: url(1), state: 'CLOSED', checks: 'none', review: 'none', closedAt: 1000 },
      ];
      expect(h.coding.todos.judge(todo, { prs, observedAt: 1001 })).toEqual({
        state: 'no_opinion',
      });
      expect(h.coding.todos.judge(todo, { prs, observedAt: 1_000_000 })).toEqual({
        state: 'failed',
        reason: '#1 closed without merging and no pull request replaced it',
      });
    } finally {
      h.db.close();
    }
  });

  test('a foreign rule and an unsupported kind give no opinion without changing compatibility', async () => {
    const h = setup();
    try {
      const todo = add(h, 'synthetic_unsupported');
      expect(h.coding.todos.judge(todo, await h.coding.todos.readFacts(todo))).toEqual({
        state: 'no_opinion',
      });
      expect(await h.coding.todos.check(todo)).toBeNull();
      const foreign = { ...todo, check: { ...todo.check!, pack: 'other' } };
      expect(await h.coding.todos.readFacts(foreign)).toBeNull();
      expect(h.coding.todos.judge(foreign, null)).toEqual({ state: 'no_opinion' });
      expect(await h.coding.todos.check(foreign)).toBeNull();
    } finally {
      h.db.close();
    }
  });
});
