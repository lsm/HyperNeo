import { describe, expect, spyOn, test } from 'bun:test';
import { vi } from 'vitest';
import { Logger } from '../../../../src/lib/logger';
import {
  bindGateway,
  DbGateway,
  gatewayFor,
  type DbGatewayReply,
  type DbGatewayRequest,
} from '../../../../src/storage/db-gateway/db-gateway';
import { spaceTaskLaneFor } from '../../../../../space/src/storage/space-task-lane.ts';
import { defineDbOp, defineRepositoryOp } from '../../../../src/storage/db-gateway/db-op';
import { DB_OPS } from '../../helpers/db-ops.ts';
import { recordWouldRefuse } from '../../../../src/storage/repositories/device-pairing-repository';
import {
  ClaudeInboxRouteRepository,
  recordClaudeInboxRoute,
} from '../../../../src/storage/repositories/claude-inbox-route-repository';
import {
  editRemoteDaemonEndpoint,
  removeRemoteDaemonSecret,
  saveRemoteDaemonSecret,
} from '../../../../src/storage/repositories/remote-daemon-secret-worker';
import {
  registerClient,
  unregisterClient,
} from '../../../../src/storage/repositories/client-registration-repository';
import {
  forgetAgentChildren,
  recordAgentChild,
} from '../../../../src/storage/repositories/agent-child-process-repository';
import { recordNeoSessionMessage } from '../../../../src/storage/repositories/neo-session-message-repository';
import {
  acceptWorkDeliveryInput,
  readCatchUpWorkers,
  recordWorkDeliveryOutcome,
} from '../../../../src/storage/repositories/work-delivery-input-repository';
import { neoNamedFolderReads } from '../../../../src/storage/repositories/neo-named-folder-worker';
import { neoWakeReads } from '../../../../src/storage/repositories/neo-refresh-reads';
import { neoTodoReads } from '../../../../src/storage/repositories/neo-matter-repository';
import { neoTodoSessionReads } from '../../../../src/storage/repositories/neo-todo-session-repository';
import { workCleanupReads } from '../../../../src/storage/repositories/work-cleanup-worker';
import { workStartedSessionReads } from '../../../../src/storage/repositories/work-started-sessions-worker';
import { codingLedgerReads } from '../../../../src/lib/neo/packs/coding/pr-ledger.ts';
import { codingTurnPrReads } from '../../../../src/lib/neo/packs/coding/turn-prs';
import { recordOperationRefusal } from '../../../../src/storage/repositories/operation-refusal-repository';
import { Database } from '../../../../src/storage/sqlite-compat';

class TestWorker {
  onmessage: ((event: MessageEvent<DbGatewayReply>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  requests: DbGatewayRequest[] = [];
  onRequest?: (request: DbGatewayRequest) => void;
  stopped = false;
  constructor(ready = true) {
    if (ready) queueMicrotask(() => this.emit({ ready: true }));
  }
  postMessage(request: DbGatewayRequest) {
    this.requests.push(request);
    this.onRequest?.(request);
  }
  terminate() {
    this.stopped = true;
  }
  emit(data: DbGatewayReply) {
    this.onmessage?.({ data } as MessageEvent<DbGatewayReply>);
  }
  crash() {
    this.onerror?.({ message: 'synthetic worker failure', preventDefault() {} } as ErrorEvent);
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const seen = { reason: 'host_not_allowed', kind: 'ws', host: 'mac.ts.net', origin: null };
const countRows = defineDbOp({
  name: 'test.countRows',
  mode: 'read',
  run: (db: Database) =>
    (db.prepare('SELECT COUNT(*) AS n FROM would_refuse_requests').get() as { n: number }).n,
});

function fixture(idleTimeoutMs?: number) {
  const workers: TestWorker[] = [];
  const gateway = new DbGateway(
    '/synthetic.db',
    null,
    undefined,
    () => {
      const worker = new TestWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    },
    undefined,
    idleTimeoutMs
  );
  return { gateway, workers };
}

describe('DbGateway', () => {
  test('sends reads and writes to their own worker and resolves each reply by id', async () => {
    const { gateway, workers } = fixture();
    const write = gateway.run(recordWouldRefuse, { seen, now: 5 });
    const read = gateway.run(countRows, undefined);
    await tick();
    const [reader, writer] = [
      workers.find((w) => w.requests[0]?.lane === 'read')!,
      workers.find((w) => w.requests[0]?.lane === 'write')!,
    ];
    expect(workers).toHaveLength(2);
    expect(writer.requests).toEqual([
      expect.objectContaining({ op: 'pairing.recordWouldRefuse', args: { seen, now: 5 } }),
    ]);
    reader.emit({ id: reader.requests[0].id, result: 3 });
    writer.emit({ id: writer.requests[0].id, error: 'database is locked' });
    expect(await read).toBe(3);
    await expect(write).rejects.toThrow('database is locked');
  });

  test('closes an idle writer before a newly queued write opens its replacement', async () => {
    const workers: TestWorker[] = [];
    const closing = Promise.withResolvers<DbGatewayRequest>();
    const gateway = new DbGateway(
      '/synthetic.db',
      null,
      undefined,
      () => {
        const worker = new TestWorker();
        if (!workers.length) {
          worker.onRequest = (request) => {
            if (request.op === null) closing.resolve(request);
          };
        }
        workers.push(worker);
        return worker as unknown as Worker;
      },
      undefined,
      10
    );
    const first = gateway.run(recordWouldRefuse, { seen, now: 5 });
    await tick();
    workers[0].emit({ id: workers[0].requests[0].id, result: null });
    await first;
    const close = await closing.promise;
    const second = gateway.run(recordWouldRefuse, { seen, now: 6 });
    await tick();
    expect(workers).toHaveLength(1);
    expect(workers[0].requests).toHaveLength(2);
    workers[0].emit({ id: close.id, result: null });
    await tick();
    expect(workers[0].stopped).toBe(true);
    expect(workers).toHaveLength(2);
    expect(workers[1].requests).toEqual([
      expect.objectContaining({ op: recordWouldRefuse.name, args: { seen, now: 6 } }),
    ]);
    workers[1].emit({ id: workers[1].requests[0].id, result: null });
    await second;
    const stopped = gateway.close();
    await tick();
    workers[1].emit({ id: workers[1].requests.at(-1)!.id, result: null });
    await stopped;
  });

  test('a background read in progress holds up no read someone waits for', async () => {
    const { gateway, workers } = fixture();
    const worker = { adapter: 'hyperneo' as const, id: 'w' };
    const background = [
      gateway.call(workStartedSessionReads, 'startedWork'),
      gateway.call(workStartedSessionReads, 'reusableWorkers', 'hyperneo', 'todo', 'neo'),
      gateway.call(workCleanupReads, 'owners'),
      gateway.call(workCleanupReads, 'markedDirectories'),
      gateway.call(workCleanupReads, 'protection', '/synthetic', worker),
      gateway.run(readCatchUpWorkers, 0),
      gateway.call(codingTurnPrReads, 'mentions', []),
      gateway.call(codingLedgerReads, 'ownerFacts'),
      gateway.call(neoTodoSessionReads, 'finishedWorkers', 0),
      gateway.call(neoTodoSessionReads, 'neoStepFacts'),
      gateway.call(neoTodoSessionReads, 'queueFacts'),
      gateway.call(neoNamedFolderReads, 'named', crypto.randomUUID(), 'neo', '/synthetic'),
    ];
    const card = gateway.call(neoTodoReads, 'getQuestion', 'card');
    const trusted = gateway.call(workStartedSessionReads, 'trustedWorker', worker);
    const wakes = gateway.run(neoWakeReads, { conversationId: 'conversation', limit: 50 });
    await tick();
    const reader = workers.find((w) => w.requests[0]?.lane === 'read')!;
    const sweeper = workers.find((w) => w.requests[0]?.lane === 'background')!;
    expect(workers).toHaveLength(2);
    expect(sweeper.requests).toHaveLength(background.length);
    expect(reader.requests.map(({ op }) => op)).toEqual([
      neoTodoReads.name,
      workStartedSessionReads.name,
      neoWakeReads.name,
    ]);
    reader.emit({ id: reader.requests[0].id, result: { askId: 'matter' } });
    expect((await card)?.askId).toBe('matter');
    reader.emit({ id: reader.requests[1].id, result: true });
    expect(await trusted).toBe(true);
    reader.emit({ id: reader.requests[2].id, result: [] });
    expect(await wakes).toEqual([]);
    for (const { id } of sweeper.requests) sweeper.emit({ id, result: null });
    await Promise.all(background);
    const closed = gateway.close();
    await tick();
    for (const worker of workers) worker.emit({ id: worker.requests.at(-1)!.id, result: null });
    await closed;
    expect(workers.every(({ stopped }) => stopped)).toBe(true);
  });

  test('reuses an idle startup reader for the first interactive read', async () => {
    const { gateway, workers } = fixture();
    gateway.useSharedBootReader();
    const startup = gateway.withBackgroundReads(() => gateway.run(countRows, undefined));
    await tick();
    expect(workers).toHaveLength(1);
    const [reader] = workers;
    expect(reader.requests[0].lane).toBe('read');
    reader.emit({ id: reader.requests[0].id, result: 1 });
    expect(await startup).toBe(1);

    gateway.splitBootReader();
    const first = gateway.run(countRows, undefined);
    await tick();
    expect(workers).toHaveLength(1);
    expect(reader.requests[1].lane).toBe('read');
    reader.emit({ id: reader.requests[1].id, result: 2 });
    expect(await first).toBe(2);

    const closed = gateway.close();
    await tick();
    reader.emit({ id: reader.requests.at(-1)!.id, result: null });
    await closed;
  });

  test('the first interactive read uses its own worker when startup still has reads queued', async () => {
    const { gateway, workers } = fixture();
    gateway.useSharedBootReader();
    const startup = gateway.withBackgroundReads(() => gateway.run(countRows, undefined));
    await tick();
    expect(workers).toHaveLength(1);
    const [bootReader] = workers;

    gateway.splitBootReader();
    gateway.splitBootReader();
    const foreground = gateway.run(countRows, undefined);
    const background = gateway.withBackgroundReads(() => gateway.run(countRows, undefined));
    await tick();
    expect(workers).toHaveLength(2);
    const foregroundReader = workers[1];
    expect(bootReader.requests.map(({ lane }) => lane)).toEqual(['read', 'background']);
    expect(foregroundReader.requests.map(({ lane }) => lane)).toEqual(['read']);
    foregroundReader.emit({ id: foregroundReader.requests[0].id, result: 2 });
    expect(await foreground).toBe(2);
    bootReader.emit({ id: bootReader.requests[0].id, result: 1 });
    bootReader.emit({ id: bootReader.requests[1].id, result: 3 });
    expect(await startup).toBe(1);
    expect(await background).toBe(3);

    const closed = gateway.close();
    await tick();
    for (const worker of workers) worker.emit({ id: worker.requests.at(-1)!.id, result: null });
    await closed;
  });

  test('restores the background lane when no client arrives during startup', async () => {
    const { gateway, workers } = fixture(20);
    gateway.useSharedBootReader();
    await new Promise((resolve) => setTimeout(resolve, 40));

    const read = gateway.withBackgroundReads(() => gateway.run(countRows, undefined));
    await tick();
    const [worker] = workers;
    expect(worker.requests[0].lane).toBe('background');
    worker.emit({ id: worker.requests[0].id, result: 1 });
    expect(await read).toBe(1);

    const closed = gateway.close();
    await tick();
    worker.emit({ id: worker.requests.at(-1)!.id, result: null });
    await closed;
  });

  test('retires a sweep-only reader early while keeping shared readers warm', async () => {
    const workers: TestWorker[] = [];
    const gateway = new DbGateway('/synthetic.db', null, undefined, () => {
      const worker = new TestWorker();
      worker.onRequest = ({ id, op }) => worker.emit({ id, result: op ? 3 : null });
      workers.push(worker);
      return worker as unknown as Worker;
    });
    const sweep = () => gateway.withBackgroundReads(() => gateway.run(countRows, undefined));
    const other = () => gateway.run({ ...countRows, background: () => true }, undefined);
    vi.useFakeTimers();
    try {
      expect(await sweep()).toBe(3);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(workers[0].stopped).toBe(true);

      expect(await other()).toBe(3);
      expect(await sweep()).toBe(3);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(workers).toHaveLength(2);
      expect(workers[1].stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(workers[1].stopped).toBe(true);

      expect(await sweep()).toBe(3);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(workers[2].stopped).toBe(true);
    } finally {
      vi.useRealTimers();
      await gateway.close();
    }
  });

  test('sweep reads share the background lane only for the duration of the sweep', async () => {
    const { gateway, workers } = fixture();
    const finished = Promise.withResolvers<void>();
    const lateRead = Promise.withResolvers<number>();
    const sweep = gateway.withBackgroundReads(async () => {
      void finished.promise.then(() => gateway.run(countRows, undefined)).then(lateRead.resolve);
      return gateway.run(countRows, undefined);
    });
    const interactive = gateway.call(neoTodoSessionReads, 'inboxStepFacts');
    await tick();

    const reader = workers.find((worker) => worker.requests[0]?.lane === 'read')!;
    const sweeper = workers.find((worker) => worker.requests[0]?.lane === 'background')!;
    expect(workers).toHaveLength(2);
    expect(reader.requests[0].args).toEqual({ method: 'inboxStepFacts', args: [] });
    const inbox = {
      candidates: [],
      running: [],
      unapproved: [],
      followUpAsks: [],
      finishedAsks: [],
      steps: [],
      cards: [],
      goals: [],
    };
    reader.emit({ id: reader.requests[0].id, result: inbox });
    expect(await interactive).toEqual(inbox);

    sweeper.emit({ id: sweeper.requests[0].id, result: 1 });
    expect(await sweep).toBe(1);
    finished.resolve();
    await tick();
    expect(sweeper.requests).toHaveLength(1);
    reader.emit({ id: reader.requests[1].id, result: 3 });
    expect(await lateRead.promise).toBe(3);

    const closed = gateway.close();
    await tick();
    for (const worker of workers) worker.emit({ id: worker.requests.at(-1)!.id, result: null });
    await closed;
  });

  test('a crashed worker rejects what it held and the next call starts a new one', async () => {
    const { gateway, workers } = fixture();
    const held = gateway.run(recordWouldRefuse, { seen, now: 5 });
    await tick();
    workers[0].crash();
    await expect(held).rejects.toThrow('synthetic worker failure');
    expect(workers[0].stopped).toBe(true);
    const next = gateway.run(recordWouldRefuse, { seen, now: 6 });
    await tick();
    expect(workers).toHaveLength(2);
    workers[1].emit({ id: workers[1].requests[0].id, result: null });
    expect(await next).toBeNull();
  });

  test('a worker that cannot start rejects the call, and the next call tries again', async () => {
    let starts = 0;
    const gateway = new DbGateway('/synthetic.db', null, undefined, () => {
      starts += 1;
      if (starts === 1) throw new Error('no worker support');
      const worker = new TestWorker();
      queueMicrotask(() => queueMicrotask(() => worker.emit({ id: 2, result: null })));
      return worker as unknown as Worker;
    });
    await expect(gateway.run(recordWouldRefuse, { seen, now: 5 })).rejects.toThrow(
      'no worker support'
    );
    expect(await gateway.run(recordWouldRefuse, { seen, now: 6 })).toBeNull();
    expect(starts).toBe(2);
  });

  test('a lane holding 1024 calls refuses the next one instead of queueing it', async () => {
    const { gateway, workers } = fixture();
    const held = Array.from({ length: 1024 }, (_, now) =>
      gateway.run(recordWouldRefuse, { seen, now })
    );
    await expect(gateway.run(recordWouldRefuse, { seen, now: 2000 })).rejects.toThrow(
      'DB gateway write queue full'
    );
    await tick();
    for (const request of workers[0].requests) workers[0].emit({ id: request.id, result: null });
    await Promise.all(held);
    void gateway.run(recordWouldRefuse, { seen, now: 3000 });
    await tick();
    expect(workers[0].requests).toHaveLength(1025);
    expect(workers[0].requests.at(-1)?.args).toEqual({ seen, now: 3000 });
  });

  test('a busy worker that keeps replying is never recycled, however long the queue', async () => {
    const workers: TestWorker[] = [];
    const gateway = new DbGateway(
      '/synthetic.db',
      null,
      undefined,
      () => {
        const worker = new TestWorker();
        workers.push(worker);
        return worker as unknown as Worker;
      },
      40
    );
    const calls = [1, 2, 3, 4].map((now) => gateway.run(recordWouldRefuse, { seen, now }));
    await tick();
    for (const request of workers[0].requests) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      workers[0].emit({ id: request.id, result: null });
    }
    expect(await Promise.all(calls)).toEqual([null, null, null, null]);
    expect(workers[0].stopped).toBe(false);
    expect(workers).toHaveLength(1);
  });

  test('a call with no reply in time fails as unknown and recycles the worker', async () => {
    const workers: TestWorker[] = [];
    const gateway = new DbGateway(
      '/synthetic.db',
      null,
      undefined,
      () => {
        const worker = new TestWorker();
        workers.push(worker);
        return worker as unknown as Worker;
      },
      20
    );
    const lost = gateway.run(recordWouldRefuse, { seen, now: 5 });
    await expect(lost).rejects.toThrow('gave no reply for 20 ms; outcome unknown');
    expect(workers[0].stopped).toBe(true);
    const next = gateway.run(recordWouldRefuse, { seen, now: 6 });
    await tick();
    workers[1].emit({ id: workers[1].requests[0].id, result: null });
    expect(await next).toBeNull();
  });

  test('a request the worker cannot receive fails without stalling the lane', async () => {
    const { gateway, workers } = fixture();
    const first = gateway.run(recordWouldRefuse, { seen, now: 5 });
    await tick();
    workers[0].postMessage = () => {
      throw new Error('could not be cloned');
    };
    await expect(gateway.run(recordWouldRefuse, { seen, now: () => 6 } as never)).rejects.toThrow(
      'could not be cloned'
    );
    workers[0].emit({ id: workers[0].requests[0].id, result: null });
    expect(await first).toBeNull();
  });

  test('waits for the worker to be ready before sending', async () => {
    const worker = new TestWorker(false);
    const gateway = new DbGateway('/synthetic.db', null, undefined, () => worker as never);
    const pending = gateway.run(recordWouldRefuse, { seen, now: 5 });
    await tick();
    expect(worker.requests).toEqual([]);
    worker.emit({ ready: true });
    await tick();
    worker.emit({ id: worker.requests[0].id, result: null });
    expect(await pending).toBeNull();
  });

  test('close asks each started worker to close its connection, stops it, and refuses later calls', async () => {
    const { gateway, workers } = fixture();
    const write = gateway.run(recordWouldRefuse, { seen, now: 5 });
    await tick();
    workers[0].emit({ id: workers[0].requests[0].id, result: null });
    await write;
    const closing = gateway.close();
    await tick();
    expect(workers[0].requests.at(-1)?.op).toBeNull();
    workers[0].emit({ id: workers[0].requests.at(-1)!.id, result: null });
    await closing;
    expect(workers[0].stopped).toBe(true);
    await expect(gateway.run(recordWouldRefuse, { seen, now: 6 })).rejects.toThrow(
      'DB gateway write closed'
    );
    expect(workers).toHaveLength(1);
  });

  test('an in-memory database runs each op inline in a transaction', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE would_refuse_requests (reason TEXT, kind TEXT, host TEXT, origin TEXT,
      count INTEGER NOT NULL DEFAULT 1, first_seen_at INTEGER, last_seen_at INTEGER)`);
    const gateway = new DbGateway(':memory:', db);
    await gateway.run(recordWouldRefuse, { seen, now: 5 });
    await gateway.run(recordWouldRefuse, { seen, now: 6 });
    expect(await gateway.run(countRows, undefined)).toBe(1);
    db.close();
  });

  test('a repository op runs only the methods it lists, on a repository over the connection', async () => {
    class Counter {
      constructor(private readonly db: Database) {}
      count() {
        return (
          this.db.prepare('SELECT COUNT(*) AS n FROM would_refuse_requests').get() as { n: number }
        ).n;
      }
      wipe() {
        this.db.prepare('DELETE FROM would_refuse_requests').run();
      }
    }
    const db = new Database(':memory:');
    db.exec('CREATE TABLE would_refuse_requests (reason TEXT)');
    db.exec("INSERT INTO would_refuse_requests VALUES ('a'), ('b')");
    const counts = defineRepositoryOp('test.counter', 'read', Counter, ['count']);
    const gateway = new DbGateway(':memory:', db);
    expect(await gateway.call(counts, 'count')).toBe(2);
    await expect(gateway.run(counts, { method: 'wipe', args: [] })).rejects.toThrow(
      'test.counter does not run wipe'
    );
    expect(await gateway.call(counts, 'count')).toBe(2);
    db.close();
  });

  test('table changes an op records replay on the main thread before its caller resumes', async () => {
    const touch = defineDbOp({
      name: 'test.touch',
      mode: 'write',
      run: (_db: Database, table: string, changes) => {
        changes.notifyChange(table, { sessionId: 's1' });
        return table;
      },
    });
    const replayed: unknown[] = [];
    const db = new Database(':memory:');
    const inline = new DbGateway(':memory:', db);
    inline.onChanges = (changes) => replayed.push(...changes);
    expect(await inline.run(touch, 'sessions')).toBe('sessions');
    expect(replayed).toEqual([{ table: 'sessions', scope: { sessionId: 's1' } }]);

    const { gateway, workers } = fixture();
    gateway.onChanges = (changes) => replayed.push(...changes);
    const pending = gateway.run(touch, 'tasks').then(() => replayed.length);
    await tick();
    workers[0].emit({
      id: workers[0].requests[0].id,
      result: 'tasks',
      changes: [{ table: 'tasks' }],
    });
    expect(await pending).toBe(2);
    workers[0].emit({ id: 99, error: 'late', changes: [{ table: 'ignored' }] } as DbGatewayReply);
    expect(replayed.at(-1)).toEqual({ table: 'tasks' });
    db.close();
  });

  test('a listener that throws during replay never strands the committed write', async () => {
    const error = spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const touch = defineDbOp({
      name: 'test.touch',
      mode: 'write',
      run: (_db: Database, _args: undefined, changes) => {
        changes.notifyChange('sessions');
        return 'done';
      },
    });
    const { gateway, workers } = fixture();
    gateway.onChanges = () => {
      throw new Error('listener failed');
    };
    const pending = gateway.run(touch, undefined);
    await tick();
    workers[0].emit({
      id: workers[0].requests[0].id,
      result: 'done',
      changes: [{ table: 'sessions' }],
    });
    expect(await pending).toBe('done');
    const db = new Database(':memory:');
    const inline = new DbGateway(':memory:', db);
    inline.onChanges = () => {
      throw new Error('listener failed');
    };
    expect(await inline.run(touch, undefined)).toBe('done');
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
    db.close();
  });

  test('an unbound connection warns once that its recorded changes went unannounced', async () => {
    const warn = spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const touch = defineDbOp({
      name: 'test.touch',
      mode: 'write',
      run: (_db: Database, table: string, changes) => changes.notifyChange(table),
    });
    const db = new Database(':memory:');
    await gatewayFor(db).run(touch, 'sessions');
    await gatewayFor(db).run(touch, 'tasks');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('sessions');
    warn.mockRestore();
    db.close();
  });

  test('gatewayFor returns the gateway bound to a connection, or an inline one', async () => {
    const db = new Database(':memory:');
    const unbound = gatewayFor(db);
    expect(gatewayFor(db)).toBe(unbound);
    const bound = new DbGateway(':memory:', db);
    bindGateway(db, bound);
    expect(gatewayFor(db)).toBe(bound);
    expect(gatewayFor(new Database(':memory:'))).not.toBe(bound);
    db.close();
  });

  test('the worker registry holds every op the daemon sends through the gateway', () => {
    expect(DB_OPS.get(recordWouldRefuse.name)).toBe(recordWouldRefuse);
    expect(DB_OPS.get(recordOperationRefusal.name)).toBe(recordOperationRefusal);
    expect(DB_OPS.get(recordClaudeInboxRoute.name)).toBe(recordClaudeInboxRoute);
    expect(DB_OPS.get(saveRemoteDaemonSecret.name)).toBe(saveRemoteDaemonSecret);
    expect(DB_OPS.get(removeRemoteDaemonSecret.name)).toBe(removeRemoteDaemonSecret);
    expect(DB_OPS.get(editRemoteDaemonEndpoint.name)).toBe(editRemoteDaemonEndpoint);
    expect(DB_OPS.get(registerClient.name)).toBe(registerClient);
    expect(DB_OPS.get(unregisterClient.name)).toBe(unregisterClient);
    expect(DB_OPS.get(recordAgentChild.name)).toBe(recordAgentChild);
    expect(DB_OPS.get(forgetAgentChildren.name)).toBe(forgetAgentChildren);
    expect(DB_OPS.get(recordNeoSessionMessage.name)).toBe(recordNeoSessionMessage);
    expect(DB_OPS.get(acceptWorkDeliveryInput.name)).toBe(acceptWorkDeliveryInput);
    expect(DB_OPS.get(recordWorkDeliveryOutcome.name)).toBe(recordWorkDeliveryOutcome);
  });

  test('a Claude inbox route is upserted through the gateway', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE claude_inbox_routes (session_id TEXT PRIMARY KEY,
      return_to TEXT NOT NULL, inbox_dir TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
    const routes = new ClaudeInboxRouteRepository(db);
    await routes.record('session-1', 'neo:a', '/inbox/one', 1);
    await routes.record('session-1', 'neo:b', '/inbox/two', 2);
    expect(routes.returnTo('session-1')).toBe('neo:b');
    expect(routes.inboxDirs()).toEqual(['/inbox/two']);
    db.close();
  });

  test('operation refusals and accepted records are distinguished through the gateway', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE operation_refusals (id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation TEXT NOT NULL, reason TEXT NOT NULL, session_id TEXT, at INTEGER NOT NULL,
      accepted INTEGER NOT NULL DEFAULT 0 CHECK (accepted IN (0, 1)))`);
    const gateway = new DbGateway(':memory:', db);
    await gateway.run(recordOperationRefusal, {
      refusal: { operation: 'task.create', reason: 'not_allowed' },
      sessionId: 'session-1',
      at: 7,
    });
    await gateway.run(recordOperationRefusal, {
      refusal: { operation: 'neo.todo.add', reason: 'pr_already_tracked', accepted: true },
      sessionId: 'session-1',
      at: 8,
    });
    expect(
      db
        .prepare(
          'SELECT operation, reason, session_id AS sessionId, at, accepted FROM operation_refusals ORDER BY id'
        )
        .all()
    ).toEqual([
      {
        operation: 'task.create',
        reason: 'not_allowed',
        sessionId: 'session-1',
        at: 7,
        accepted: 0,
      },
      {
        operation: 'neo.todo.add',
        reason: 'pr_already_tracked',
        sessionId: 'session-1',
        at: 8,
        accepted: 1,
      },
    ]);
    db.close();
  });
});

describe('spaceTaskLaneFor', () => {
  const touch = defineDbOp<undefined, void>({
    name: 'test.touchSpaceTasks',
    mode: 'write',
    run: (_db, _args, changes) => changes.notifyChange('space_tasks', { taskId: 'task-1' }),
  });

  test('runs on the lane the facade bound to the connection', async () => {
    const db = new Database(':memory:');
    const lane = new DbGateway(':memory:', db);
    const replayed: string[] = [];
    lane.onChanges = (changes) => replayed.push(...changes.map((change) => change.table));
    bindGateway(db, lane);
    const fallback: string[] = [];

    await spaceTaskLaneFor(db, { notifyChange: (table) => fallback.push(table) }).run(
      touch,
      undefined
    );

    expect(replayed).toEqual(['space_tasks']);
    expect(fallback).toEqual([]);
    db.close();
  });

  test('replays into the caller changes when no lane is bound', async () => {
    const db = new Database(':memory:');
    const notified: unknown[] = [];

    await spaceTaskLaneFor(db, {
      notifyChange: (table, scope) => notified.push({ table, scope }),
    }).run(touch, undefined);

    expect(notified).toEqual([{ table: 'space_tasks', scope: { taskId: 'task-1' } }]);
    db.close();
  });
});
