import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { describe, expect, spyOn, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type {
  NeoPack,
  NeoTodoCheckResult,
  NeoTodoJudgement,
} from '../../../../src/lib/neo/pack-contract.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import type { OperationOutcome } from '../../../../src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const check = (url: string) => ({ pack: 'coding', kind: 'pr_merged', params: { urls: [url] } });
const merged: NeoTodoCheckResult = { done: true, evidence: '#1 merged' };

function setup(result: NeoTodoCheckResult = merged, judgement?: NeoTodoJudgement) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db);
  const store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo',
    originMessageId: 'm1',
    title: 'Card',
    request: 'Ship it',
    createdAt: 1,
  });
  let during: (todo: NeoTodo) => void = () => {};
  const pack = {
    id: 'coding',
    describe: 'coding',
    instructions: () => null,
    ...(judgement ? { readFacts: async () => null, judge: () => judgement } : {}),
    todos: {
      schema: () => {},
      check: async (todo: NeoTodo) => {
        during(todo);
        return result;
      },
    },
  } satisfies NeoPack;
  const told: string[] = [];
  const runner = createNeoTodoRunner({
    limits: () => ({ running: 99, perGroup: 99 }),
    write: gatewayFor(db).run.bind(gatewayFor(db)),
    store,
    sessions: new NeoTodoSessionRepository(db),
    invoke: async () => ({ kind: 'completed', value: null }) as OperationOutcome,
    packs: () => [pack],
    tell: async () => {},
    attend: async (event) => {
      told.push(String(event.facts.text));
    },
    changed: () => {},
  });
  const add = (url = 'https://github.com/o/r/pull/1') => {
    const todo = store.addTodo(
      crypto.randomUUID(),
      'ask',
      {
        title: 'Ship',
        doneWhen: 'Merged',
        check: check(url),
        instruction: 'Ship it.',
        named: null,
      },
      1
    );
    return store.updateTodo(todo, { state: 'doing', startedAt: 1 }, 1);
  };
  return {
    db,
    store,
    runner,
    told,
    add,
    whileChecking: (fn: (todo: NeoTodo) => void) => {
      during = fn;
    },
  };
}

describe('a todo check revalidates the one todo it checked', () => {
  test('a refresh over 231 checked todos scans the checkable todos no more than a refresh over one', async () => {
    const scans = spyOn(NeoAskTodoRepository.prototype, 'listCheckable');
    const scansFor = async (count: number) => {
      const { runner, add } = setup({ done: false, evidence: null });
      for (let i = 0; i < count; i++) add(`https://github.com/o/r/pull/${i}`);
      scans.mockClear();
      await runner.refresh(() => {});
      return scans.mock.calls.length;
    };
    try {
      const one = await scansFor(1);
      const many = await scansFor(231);
      expect(many).toBe(one);
    } finally {
      scans.mockRestore();
    }
  });

  test.each(['todo', 'doing', 'blocked'] as const)(
    'a passing custom check completes a %s todo on refresh',
    async (state) => {
      const { store, runner, add } = setup();
      const todo = add();
      store.updateTodo(todo, { state }, 2);
      await runner.refresh(() => {});
      expect(store.getTodo(todo.id)).toMatchObject({ state: 'done', evidence: '#1 merged' });
    }
  );

  test('an unchanged todo takes the result of its check', async () => {
    const { store, runner, add } = setup();
    const todo = add();
    await runner.refresh(() => {});
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'done', evidence: '#1 merged' });
  });

  test('a todo removed while its check runs keeps its removal', async () => {
    const { store, runner, told, add, whileChecking } = setup();
    const todo = add();
    whileChecking((checked) =>
      store.updateTodo(store.getTodo(checked.id)!, { state: 'removed', reason: 'Not needed' }, 2)
    );
    await runner.refresh(() => {});
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'removed', evidence: null });
    expect(told).toEqual([]);
  });

  test('a todo whose ask closes while its check runs is not finished', async () => {
    const { db, store, runner, add, whileChecking } = setup();
    const todo = add();
    whileChecking(() =>
      db.prepare("UPDATE neo_matters SET status = 'done' WHERE id = 'ask'").run()
    );
    await runner.refresh(() => {});
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'doing', evidence: null });
  });

  test('a todo whose check is edited while the old check runs ignores the old result', async () => {
    const { db, store, runner, add, whileChecking } = setup();
    const todo = add();
    whileChecking((checked) =>
      db
        .prepare('UPDATE neo_todos SET check_json = ? WHERE id = ?')
        .run(JSON.stringify(check('https://github.com/o/r/pull/2')), checked.id)
    );
    await runner.refresh(() => {});
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'doing', evidence: null });
  });
});
