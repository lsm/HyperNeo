import { describe, expect, test } from 'bun:test';
import type { Result, WorkAdapter, WorkDelivery } from '../../../../src/lib/drivers/types';
import { createWorkVerbOperations } from '../../../../src/lib/drivers/work-operations';
import { readDriverOutcome } from '../../../../src/lib/neo/driver-work';
import { planTurnTodo } from '../../../../src/lib/neo/turn-todo';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import { createOperationRegistry } from '../../../../src/lib/operations/registry';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway';
import { todoAccountReads } from '../../../../src/storage/repositories/neo-todo-account-worker';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository';
import { WorkDeliveryInputRepository } from '../../../../src/storage/repositories/work-delivery-input-repository';
import {
  readReusableWorkers,
  readSameMatterWorkers,
  recordWorkerStarted,
} from '../../../../src/storage/repositories/work-started-sessions-worker';
import {
  deliveryKeys,
  readTurnTodoFacts,
  retargetDeliveryInput,
} from '../../../../src/storage/repositories/work-turn-todo-worker';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';

const place = { machine: 'imac', folder: '/focus/repo', name: 'repo' };
let workers = 0;

function setup(
  send: () => Promise<Result<WorkDelivery>>,
  markUnusable?: () => Promise<void>,
  compact: (
    store: NeoAskTodoRepository
  ) => ReturnType<NonNullable<WorkAdapter['compact']>> = async () => ({
    ok: true,
    value: { compacted: true },
  })
) {
  const idle = { adapter: 'claude-desktop', id: `w-idle-${++workers}` };
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const inputs = new WorkDeliveryInputRepository(db);
  store.openMatter({
    id: 'mine',
    projectId: null,
    sessionId: 'neo-a',
    originMessageId: null,
    title: 'mine',
    request: 'mine',
    createdAt: 1,
  });
  const todo = (id: string) =>
    store.addTodo(
      id,
      'mine',
      { title: id, doneWhen: 'Observed', check: null, instruction: 'Go', named: null },
      1
    );
  todo('first');
  sessions.create('first', { verb: 'start', adapter: 'claude-desktop', place });
  sessions.recordRef('first', idle);
  recordWorkerStarted(db, idle, {
    startedBy: 'neo-a',
    todoId: 'first',
    machine: 'imac',
    harness: 'claude-desktop',
  });
  store.updateTodo(store.getTodo('first')!, { state: 'done', startedAt: 1 }, 2);
  todo('second');
  sessions.create('second', { verb: 'start', adapter: 'claude-desktop', place });
  const adapter: WorkAdapter = {
    id: 'claude-desktop',
    identity: { fixedProvider: 'anthropic', configurable: false },
    capabilities: ['find', 'start', 'send'],
    find: () => [
      {
        place,
        lastActivityAt: 1,
        openCount: 1,
        archivedCount: 0,
        adapters: ['claude-desktop'],
        work: [{ ref: idle, title: idle.id, place, status: 'done' as const, lastActivityAt: 1 }],
      },
    ],
    start: async (request) => ({
      ok: true,
      value: {
        ref: { adapter: 'claude-desktop', id: 'fresh' },
        title: request.title,
        place,
        status: 'running',
        lastActivityAt: 2,
      },
    }),
    compact: () => compact(store),
    send,
  };
  const registry = createOperationRegistry(
    createWorkVerbOperations({
      adapters: () => [adapter],
      startedIdentity: async () => ({
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        effort: 'medium',
      }),
      remote: { list: () => [], invoke: async () => ({}) },
      daemonName: 'imac',
      freeWorkers: (id, todoId, sessionId) => readReusableWorkers(db, id, todoId, sessionId),
      reusePolicy: async (adapterId, todoId) => ({
        mode: 'long_lived',
        sameMatter: todoId
          ? readSameMatterWorkers(db, 'mine', todoId, adapterId).map(({ id }) => id)
          : [],
      }),
      claimWorker: async (ref, todoId) => sessions.claimWorker(ref, todoId ?? null),
      unclaimWorker: async (todoId, ref) => sessions.unclaimWorker(todoId, ref),
      recordWorkerReuse: async (todoId, value) => sessions.recordWorkerReuse(todoId, value),
      markUnusable: markUnusable ?? (async () => {}),
      acceptedTodo: (todoId) => !!store.getTodo(todoId),
      isOpenTodo: (todoId) =>
        ['todo', 'doing', 'blocked'].includes(store.getTodo(todoId)?.state ?? ''),
      workInputs: {
        accept: (todoId, from, target, message) =>
          inputs.accept(todoId, from, target as never, message, Date.now()),
        recordOutcome: (id, target, outcome) =>
          inputs.recordOutcome(
            id,
            readDriverOutcome(target as never, { kind: 'completed', value: outcome }) as never,
            Date.now()
          ),
        recordFailure: (id, error) =>
          inputs.recordOutcome(id, { failure: String(error) }, Date.now()),
        retarget: (id, ref) => retargetDeliveryInput(db, id, ref),
      },
    })
  );
  const start = () =>
    invokeOperation(
      registry,
      'work.start',
      {
        adapter: 'claude-desktop',
        place,
        title: 'repo',
        message: 'Fix it.',
        todoId: 'second',
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        effort: 'medium',
      },
      { source: 'mcp', sessionId: 'neo-a', role: 'neo' }
    );
  const todoOf = (id: string, inputsSeen: string[] = []) =>
    planTurnTodo({ id, inputs: inputsSeen }, readTurnTodoFacts(db, idle))?.todo ?? null;
  const row = () => inputs.list('second')[0];
  const finish = () => {
    const second = store.getTodo('second')!;
    if (second.state !== 'done')
      store.updateTodo(second, { state: 'done', finishedAt: Date.now() }, Date.now());
  };
  const accountWorkers = async (todoId: string) =>
    (
      await gatewayFor(db).call(todoAccountReads, 'read', { since: 0, until: Date.now() + 1 })
    ).accounts.find(({ todo }) => todo.id === todoId)?.workers;
  const caughtUp = () =>
    inputs.catchUpWorkerRefs(Date.now() - 24 * 60 * 60_000).map(({ ref }) => ref);
  return { db, idle, start, todoOf, row, sessions, finish, accountWorkers, caughtUp };
}

describe('work.start reuse names the worker it may have reached', () => {
  test('an uncertain reused send and its late turn take the credit from the first todo', async () => {
    const h = setup(async () => ({
      ok: false,
      reason: 'not_delivered',
      detail: 'Delivery is uncertain.',
    }));
    expect(h.todoOf('before')).toBe('first');
    await h.start();
    expect(h.row().target).toMatchObject({ ref: h.idle });
    expect(h.todoOf('late')).toBeNull();
  });

  test('a send interrupted before its acknowledgement also takes the credit', async () => {
    const h = setup(async () => {
      throw new Error('transport lost');
    });
    expect(await h.start()).toMatchObject({ kind: 'failed' });
    expect(h.row().target).toMatchObject({ ref: h.idle });
    expect(h.todoOf('late')).toBeNull();
  });

  test.each([
    ['notSent', { ok: false, reason: 'not_delivered', detail: 'refused', notSent: true }],
    ['not_open', { ok: false, reason: 'not_open', detail: 'closed' }],
    ['not_found', { ok: false, reason: 'not_found', detail: 'gone' }],
  ] as const)('a %s rejection then a fresh start leaves no stale ref', async (_, rejection) => {
    const h = setup(async () => rejection as Result<WorkDelivery>);
    await h.start();
    expect(h.row().target).not.toHaveProperty('ref');
    expect(h.todoOf('t1')).toBe('first');
  });

  test('a not_open rejection whose bookkeeping throws leaves no stale ref', async () => {
    const h = setup(
      async () => ({ ok: false, reason: 'not_open', detail: 'closed' }),
      async () => {
        throw new Error('storage unavailable');
      }
    );
    expect(await h.start()).toMatchObject({ kind: 'failed' });
    expect(h.row().target).not.toHaveProperty('ref');
    expect(h.todoOf('t1')).toBe('first');
  });

  test('a successful reuse keeps its send key on the outcome', async () => {
    const h = setup(async () => ({
      ok: true,
      value: { delivered: true, steeredIntoTurnId: 'reused-turn' },
    }));
    expect(await h.start()).toMatchObject({ kind: 'completed', value: { ok: true } });
    expect(h.todoOf('reused-turn')).toBe('second');
  });
});

describe('work.start reuse gives a compaction turn to its todo', () => {
  const compacted = (turnId?: string) => async () => ({
    ok: true as const,
    value: { compacted: true, ...(turnId ? { turnId } : {}) },
  });
  const delivered = async () => ({
    ok: true as const,
    value: { delivered: true, steeredIntoTurnId: 'reused-turn' },
  });

  test('a compacted reused start gives the compaction turn to its todo', async () => {
    const h = setup(delivered, undefined, compacted('compaction-turn'));
    expect(await h.start()).toMatchObject({ kind: 'completed', value: { ok: true } });
    expect(h.todoOf('compaction-turn')).toBe('second');
    expect(h.todoOf('reused-turn')).toBe('second');
  });

  test('a paired compaction stays on its host during catch-up and accounting', async () => {
    const h = setup(delivered);
    const worker = { ...h.idle, daemon: 'peer' };
    h.sessions.recordWorkerReuse('second', { worker, result: 'compacted', turnId: 'summary' });
    h.finish();
    expect(h.caughtUp()).toEqual([worker]);
    expect(await h.accountWorkers('second')).toEqual([worker]);
  });

  test('a compaction whose send then fails still gives its turn to the todo', async () => {
    const h = setup(
      async () => ({ ok: false, reason: 'not_delivered', detail: 'refused', notSent: true }),
      undefined,
      compacted('compaction-turn')
    );
    await h.start();
    expect(h.row().target).not.toHaveProperty('ref');
    expect(h.todoOf('compaction-turn')).toBe('second');
    expect(h.caughtUp()).toContainEqual(h.idle);
    h.finish();
    expect(await h.accountWorkers('second')).toContainEqual(h.idle);
  });

  test('a compaction whose todo closes before the send still gives its turn to the todo', async () => {
    let sent = false;
    const h = setup(
      async () => {
        sent = true;
        return delivered();
      },
      undefined,
      async (store) => {
        store.updateTodo(
          store.getTodo('second')!,
          { state: 'done', finishedAt: Date.now() },
          Date.now()
        );
        return compacted('compaction-turn')();
      }
    );
    await h.start();
    expect(sent).toBe(false);
    expect(h.todoOf('compaction-turn')).toBe('second');
    expect(h.caughtUp()).toContainEqual(h.idle);
    expect(await h.accountWorkers('second')).toContainEqual(h.idle);
  });

  test('a later reuse decision for the same todo keeps the compaction turn', async () => {
    const h = setup(delivered);
    const other = { adapter: 'claude-desktop', id: 'w-other' };
    h.sessions.recordWorkerReuse('first', {
      worker: h.idle,
      result: 'compacted',
      turnId: 'compaction-turn',
    });
    h.sessions.recordWorkerReuse('first', { worker: other, result: 'fresh', reason: 'released' });
    expect(readTurnTodoFacts(h.db, h.idle).keys['compaction-turn']).toEqual(['first']);
    expect(await h.accountWorkers('first')).toContainEqual(h.idle);
  });

  test('a compaction fact naming another worker adds nothing to this worker', async () => {
    const h = setup(delivered);
    const other = { adapter: 'claude-desktop', id: 'w-other' };
    h.sessions.recordWorkerReuse('first', {
      worker: other,
      result: 'compacted',
      turnId: 'other-turn',
    });
    expect(readTurnTodoFacts(h.db, h.idle).keys).not.toHaveProperty('other-turn');
    expect(await h.accountWorkers('first')).toContainEqual(other);
  });

  test('a confirmed compaction without an id still reuses the worker and adds no key', async () => {
    const h = setup(delivered, undefined, compacted());
    expect(await h.start()).toMatchObject({ kind: 'completed', value: { ok: true } });
    expect(h.todoOf('reused-turn')).toBe('second');
    expect(Object.keys(readTurnTodoFacts(h.db, h.idle).keys).sort()).toEqual(
      deliveryKeys(h.row()).sort()
    );
  });
});
