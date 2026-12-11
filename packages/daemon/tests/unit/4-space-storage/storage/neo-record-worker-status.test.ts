import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { WorkRef } from '../../../../src/lib/drivers/types.ts';
import type { OperationOutcome } from '../../../../src/lib/operations/invoke.ts';
import type { DbOp } from '../../../../src/storage/db-gateway/db-op.ts';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { DB_OPS } from '../../../../src/storage/db-gateway/db-ops.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { runMigration588 } from '../../../../src/storage/schema/m588-neo-todo-live-since.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const worker = { adapter: 'claude-desktop', id: 'w1' };
const status = (value: Record<string, unknown>) =>
  ({ kind: 'completed', value: { ok: true, value } }) as OperationOutcome;
const failed = {
  kind: 'completed',
  value: { ok: false, reason: 'busy', detail: '' },
} as OperationOutcome;

describe('recordWorkerStatus', () => {
  let db: Database, sessions: NeoTodoSessionRepository, gateway: DbGateway;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Work',
      request: 'Work',
      createdAt: 1,
    });
    store.addTodo(
      'step',
      'ask',
      { title: 'step', doneWhen: 'done', check: null, instruction: null, named: null },
      1
    );
    sessions = new NeoTodoSessionRepository(db);
    gateway = new DbGateway(':memory:', db);
    sessions.bind('step', worker, 10);
    sessions.recordStartedAt('step', 10);
  });
  afterEach(async () => {
    await gateway.close();
    db.close();
  });
  const record = (ref: WorkRef, outcome: OperationOutcome, now: number) =>
    gateway.run(DB_OPS.get('neo.workerStatusWrites') as DbOp<unknown, boolean>, {
      method: 'recordWorkerStatus',
      args: ['step', ref, outcome, now],
    });

  const stored = () => {
    const card = sessions.readCard('step');
    return {
      status: card?.liveStatus,
      since: card?.liveSince,
      check: sessions.readCardCheck('step'),
    };
  };

  test('the time moves only when the judged status changes', async () => {
    expect(await record(worker, status({ status: 'running', lastActivityAt: 20 }), 100)).toBe(true);
    expect(await record(worker, status({ status: 'running', lastActivityAt: 30 }), 200)).toBe(
      false
    );
    expect(stored()).toEqual({
      status: 'running',
      since: 100,
      check: { checkedAt: 200, unchecked: false },
    });
    await record(worker, status({ status: 'done', lastActivityAt: 40, lastReplyAt: 40 }), 300);
    expect(stored()).toMatchObject({ status: 'done', since: 300 });
  });

  test('a worker that has not replied since the step started is still running', async () => {
    await record(worker, status({ status: 'done', lastActivityAt: 5, lastReplyAt: 5 }), 100);
    expect(stored()).toMatchObject({ status: 'running', since: 100 });
  });

  test('a failed read keeps the status and marks the check unknown', async () => {
    await record(worker, status({ status: 'running', lastActivityAt: 20 }), 100);
    expect(await record(worker, failed, 200)).toBe(false);
    expect(stored()).toEqual({
      status: 'running',
      since: 100,
      check: { checkedAt: 200, unchecked: true },
    });
  });

  test('leaving a prompt clears the one-time notice', async () => {
    sessions.recordNeedsYouSince('step', 50);
    await record(worker, status({ status: 'needs_you', lastActivityAt: 20, lastReplyAt: 20 }), 100);
    expect(sessions.readNeedsYouSince('step')).toBe(50);
    await record(worker, status({ status: 'running', lastActivityAt: 30 }), 200);
    expect(sessions.readNeedsYouSince('step')).toBeNull();
  });

  test('a read of a worker the step no longer uses writes nothing', async () => {
    await record(worker, status({ status: 'running', lastActivityAt: 20 }), 100);
    expect(
      await record({ ...worker, id: 'old' }, status({ status: 'failed', lastActivityAt: 30 }), 200)
    ).toBe(false);
    expect(stored()).toEqual({
      status: 'running',
      since: 100,
      check: { checkedAt: 100, unchecked: false },
    });
  });
});

describe('runMigration588', () => {
  test('adds live_since once and leaves earlier rows without it', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE neo_todo_sessions (todo_id TEXT, live_status TEXT);
      INSERT INTO neo_todo_sessions VALUES ('old', 'running');`);
    runMigration588(db);
    runMigration588(db);
    expect(db.prepare('SELECT todo_id, live_since FROM neo_todo_sessions').all()).toEqual([
      { todo_id: 'old', live_since: null },
    ]);
    db.close();
  });
});
