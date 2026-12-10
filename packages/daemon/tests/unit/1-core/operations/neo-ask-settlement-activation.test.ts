import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { vi } from 'vitest';
import type { NeoAsk, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { createNeoMatterRecordOperations } from '../../../../src/lib/neo/matter-record-operations.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

type Receipt =
  | { ok: false; reason: string }
  | { ok: true; matter: NeoAsk; todos: NeoTodo[]; records?: string[] };
describe('activated ask settlement', () => {
  let db: Database;
  let store: NeoAskTodoRepository;
  let sessions: NeoTodoSessionRepository;
  let ops: ReturnType<typeof createNeoMatterRecordOperations>;
  let beforeWrite: () => void | Promise<void>;
  let afterWrite: () => void | Promise<void>;
  let onStop: (todo: NeoTodo) => Promise<string | null>;
  const effects: string[] = [];
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    createCodingPackTables(db);
    store = new NeoAskTodoRepository(db);
    sessions = new NeoTodoSessionRepository(db);
    effects.length = 0;
    beforeWrite = () => {};
    afterWrite = () => {};
    onStop = async () => null;
    const gateway = gatewayFor(db),
      call = gateway.call.bind(gateway);
    gateway.call = (async (op, method, ...args) => {
      if (op.name === 'neo.matterSettlementWrites') await beforeWrite();
      const result = await Reflect.apply(call, gateway, [op, method, ...args]);
      if (op.name === 'neo.matterSettlementWrites') await afterWrite();
      return result;
    }) as typeof gateway.call;
    ops = Reflect.apply(createNeoMatterRecordOperations, undefined, [
      store,
      sessions,
      {
        start: async () => {
          throw new Error('No dispatch');
        },
        proceed: async () => {},
        retry: async () => {},
        stop: async (todo: NeoTodo) => {
          db.exec('BEGIN');
          db.exec('ROLLBACK');
          effects.push(`stop:${todo.id}`);
          return onStop(todo);
        },
      },
      () => null,
      () => true,
      () => [],
      () => [],
      () => null,
      async (todos: NeoTodo[]) => todos,
      {
        gateway,
        changed: () => {
          effects.push('changed');
        },
      },
    ]);
    store.openMatter({
      id: 'ask',
      title: 'Work',
      request: 'Keep work',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      createdAt: 1,
    });
    seed('first');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await gatewayFor(db).close();
    db.close();
  });
  const seed = (id: string, askId = 'ask') => {
    const todo = store.addTodo(
      id,
      askId,
      { title: id, doneWhen: 'Observed', check: null, instruction: null, named: null },
      1
    );
    sessions.create(id, { verb: 'send', ref: { adapter: 'hyperneo', id } });
    sessions.recordRef(id, { adapter: 'hyperneo', id }, 2);
    return store.updateTodo(
      todo,
      { state: 'doing', report: 'Full report 🦊\n'.repeat(20000), reason: 'Previous diagnostic' },
      2
    );
  };
  const settle = (status: 'done' | 'dropped' = 'dropped') =>
    ops
      .find((op) => op.name === 'neo.matter.settle')!
      .execute(
        { matterId: 'ask', status, outcome: 'Explicitly ended' },
        { source: 'rpc', principal: 'local' }
      ) as Promise<Receipt>;
  const snapshot = () => ({
    ask: store.getMatter('ask'),
    todos: store.listTodos('ask'),
    questions: store.listQuestions('ask'),
  });
  const question = () =>
    store.askQuestion(
      'card',
      'ask',
      {
        kind: 'reply',
        todoId: 'first',
        text: 'Choose',
        options: null,
        multiple: false,
        yesLabel: null,
        noLabel: null,
      },
      3
    );
  const reopen = () =>
    ops
      .find((op) => op.name === 'neo.matter.propose')!
      .execute(
        { title: 'Work', request: 'Keep work', sourcePlan: null, todos: [] },
        { source: 'mcp', role: 'neo', sessionId: 'neo' }
      ) as Promise<Receipt>;
  const historicalChild = () => {
    db.prepare('DELETE FROM neo_todos WHERE id=?').run('first');
    store.openMatter({
      id: 'child',
      parentId: 'ask',
      title: 'Child',
      request: 'Child work',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      createdAt: 1,
    });
    seed('child-work', 'child');
    store.askQuestion(
      'child-card',
      'child',
      {
        kind: 'reply',
        todoId: 'child-work',
        text: 'Choose',
        options: null,
        multiple: false,
        yesLabel: null,
        noLabel: null,
      },
      3
    );
  };

  test.each(['rpc', 'mcp'] as const)(
    '%s done refuses unfinished work before stopping any worker',
    async (source) => {
      question();
      const before = snapshot();
      const result = await ops
        .find((op) => op.name === 'neo.matter.settle')!
        .execute(
          { matterId: 'ask', status: 'done', outcome: 'Too soon' },
          { source, principal: 'local', role: 'neo', sessionId: 'neo' }
        );
      expect(result).toMatchObject({
        ok: false,
        reason: expect.stringContaining('todos_unfinished:'),
      });
      expect(snapshot()).toEqual(before);
      expect(effects).toEqual([]);
    }
  );

  test('an unexplained legacy removal can settle dropped without certifying done', async () => {
    store.updateTodo(store.getTodo('first')!, { state: 'removed', reason: null }, 3);
    const before = snapshot();
    expect(await settle('done')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('settle dropped'),
    });
    expect(snapshot()).toEqual(before);
    expect(effects).toEqual([]);
    expect(await settle('dropped')).toMatchObject({
      ok: true,
      matter: { status: 'dropped' },
      todos: [{ state: 'removed', reason: null }],
    });
  });

  test('dropping an ask answers its open request todo once, and a repeat settle adds none', async () => {
    store.updateTodo(store.getTodo('first')!, { named: { requestFrom: 'stranger' } }, 3);
    const replies = () =>
      (
        db.prepare("SELECT payload FROM job_queue WHERE queue = 'neo.request.reply'").all() as {
          payload: string;
        }[]
      ).map((row) => JSON.parse(row.payload));
    expect(await settle('dropped')).toMatchObject({ ok: true, matter: { status: 'dropped' } });
    expect(replies()).toEqual([
      {
        todoId: 'first',
        to: 'stranger',
        from: 'neo',
        text: 'Neo closed your request "first" as removed: Explicitly ended\nNo todo was added for it.',
      },
    ]);
    await settle('dropped');
    expect(replies()).toHaveLength(1);
  });

  test('settling a request ask with other work tells its sender each final state once', async () => {
    const request = store.addTodo(
      'request',
      'ask',
      {
        title: 'Label and review',
        doneWhen: 'Neo replied',
        check: null,
        instruction: null,
        named: { requestFrom: 'stranger' },
      },
      1
    );
    store.updateTodo(request, { state: 'done', reason: 'Split' }, 3);
    const replies = () =>
      (
        db.prepare("SELECT payload FROM job_queue WHERE queue = 'neo.request.reply'").all() as {
          payload: string;
        }[]
      ).map((row) => JSON.parse(row.payload));
    expect(await settle('dropped')).toMatchObject({ ok: true, matter: { status: 'dropped' } });
    expect(replies()).toEqual([
      {
        todoId: 'request',
        key: 'neo-request-settled:ask',
        to: 'stranger',
        from: 'neo',
        text: 'Your request "Label and review" is finished:\n"first" (first) removed: The ask was settled dropped.',
      },
    ]);
    await settle('dropped');
    expect(replies()).toHaveLength(1);
  });

  test('current admission, sweeps and receipts avoid the main repository', async () => {
    const report = store.getTodo('first')!.report;
    vi.spyOn(store, 'getMatter').mockImplementation(() => {
      throw new Error('Main settlement admission');
    });
    vi.spyOn(store, 'listTodos').mockImplementation(() => {
      throw new Error('Main settlement sweep');
    });
    const result = await settle();
    expect(result).toMatchObject({ ok: true, todos: [{ state: 'removed', report }] });
    expect(effects).toEqual(['stop:first', 'changed']);
  });

  test('late failure rolls back the header, full todos and open card without publishing', async () => {
    question();
    const before = snapshot();
    db.exec(
      "CREATE TRIGGER fail_card BEFORE UPDATE ON neo_questions BEGIN SELECT RAISE(ABORT, 'late settlement failure'); END"
    );
    await expect(settle()).rejects.toThrow('late settlement failure');
    expect(snapshot()).toEqual(before);
    expect(effects).toEqual(['stop:first']);
  });

  test.each(['done', 'dropped'] as const)(
    '%s stop failure leaves work open with its partial-stop diagnostic',
    async (status) => {
      seed('second');
      if (status === 'done')
        for (const todo of store.listTodos('ask'))
          store.updateTodo(todo, { state: 'done', evidence: 'Observed' }, 3);
      sessions.recordRef('first', { adapter: 'hyperneo', id: 'worker' }, 2);
      onStop = async (todo) => (todo.id === 'second' ? 'stop_failed: offline' : null);
      const before = snapshot(),
        result = await settle(status);
      expect(result).toMatchObject({
        ok: false,
        reason: expect.stringContaining('stopped: first'),
      });
      expect(result).toMatchObject({
        reason: expect.stringContaining('second: stop_failed: offline'),
      });
      expect(snapshot()).toEqual(before);
      expect(effects).toEqual(['stop:first', 'stop:second']);
    }
  );

  test('a todo added during stops prevents done without publishing a settlement', async () => {
    store.updateTodo(store.getTodo('first')!, { state: 'done', evidence: 'Observed' }, 3);
    onStop = async () => {
      seed('late');
      onStop = async () => null;
      return null;
    };
    const result = await settle('done');
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('late (late)') });
    expect(store.getMatter('ask')?.status).toBe('open');
    expect(store.getTodo('first')?.state).toBe('done');
    expect(store.getTodo('late')?.state).toBe('doing');
    expect(effects).toEqual(['stop:first']);
  });
  test('a replacement binding is cleaned up after commit', async () => {
    sessions.recordRef('first', { adapter: 'hyperneo', id: 'prior-worker' }, 2);
    beforeWrite = () => {
      sessions.recordRef('first', { adapter: 'hyperneo', id: 'replacement' }, 3);
    };
    expect((await settle()).ok).toBe(true);
    expect(effects).toEqual(['stop:first', 'changed', 'stop:first']);
  });

  test('settlement publishes only after its writer receipt returns', async () => {
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
      }),
      atWrite = new Promise<void>((resolve) => {
        reached = resolve;
      });
    afterWrite = async () => {
      reached();
      await gate;
    };
    const pending = settle();
    try {
      expect(await Promise.race([atWrite.then(() => 'write'), pending.then(() => 'early')])).toBe(
        'write'
      );
      expect(store.getMatter('ask')!.status).toBe('dropped');
      expect(effects).toEqual(['stop:first']);
    } finally {
      release();
      await pending;
    }
    expect(effects).toEqual(['stop:first', 'changed']);
  });

  test('a competing settle wins without an overwrite or a new publication', async () => {
    beforeWrite = () => {
      store.settleMatter(store.getMatter('ask')!, 'dropped', 'Other actor', 3);
    };
    expect(await settle()).toMatchObject({
      ok: false,
      reason: 'ask_settled: this ask is dropped.',
    });
    expect(store.getMatter('ask')!.outcome).toBe('Other actor');
    expect(effects).toEqual(['stop:first']);
  });

  test('missing and settled asks cause neither stops nor publications', async () => {
    store.settleMatter(store.getMatter('ask')!, 'done', 'Ended', 3);
    expect(await settle()).toMatchObject({ ok: false, reason: 'ask_settled: this ask is done.' });
    db.prepare('DELETE FROM neo_matters WHERE id=?').run('ask');
    expect(await settle()).toMatchObject({
      ok: false,
      reason: expect.stringContaining('not_found:'),
    });
    expect(effects).toEqual([]);
  });

  test('a failed stop cannot claim an already-settled ask is still open', async () => {
    onStop = async () => {
      store.settleMatter(store.getMatter('ask')!, 'dropped', 'Other actor ended it', 3);
      return 'stop_failed: offline';
    };
    expect(await settle()).toMatchObject({
      ok: false,
      reason: 'ask_settled: this ask is dropped.',
    });
    expect(store.getMatter('ask')!.outcome).toBe('Other actor ended it');
    expect(effects).toEqual(['stop:first']);
  });

  test('reopening a parent leaves it open and retains historical child reports and cards', async () => {
    historicalChild();
    const child = store.getTodo('child-work'),
      card = store.getQuestion('child-card');
    expect(await reopen()).toMatchObject({
      ok: true,
      matter: { status: 'open' },
      todos: [{ id: 'child-work', report: child!.report }],
    });
    expect(store.getTodo('child-work')).toEqual(child);
    expect(store.getQuestion('child-card')).toEqual(card);
    expect(effects).toEqual([]);
    await reopen();
    expect(effects).toEqual([]);
  });

  test('reopening a historical parent retains its own work', async () => {
    historicalChild();
    seed('root-late');
    expect(await reopen()).toMatchObject({ ok: true, matter: { status: 'open' } });
    expect(store.getTodo('root-late')!.state).toBe('doing');
    expect(effects).toEqual([]);
  });
});
