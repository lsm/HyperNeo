import { describe, expect, test } from 'bun:test';
import type {
  WorkCallContext,
  WorkRef,
  WorkStatus,
  WorkTurnFact,
} from '../../../../src/lib/drivers/types.ts';
import {
  recordWorkerTurns,
  catchUpWorkerTurns,
  planTurnCatchUp,
} from '../../../../src/lib/neo/turn-recording.ts';
import { WorkDeliveryInputRepository } from '../../../../src/storage/repositories/work-delivery-input-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const ref = { adapter: 'hyperneo', id: 'worker' };
const fact = (id: string) => ({
  id,
  startedAt: 1,
  endedAt: 2,
  ended: 'success',
  inputs: [],
  urls: [],
  finalUrls: [],
  complete: true,
  cursor: id,
});

function reader(turns: number) {
  const reads: unknown[][] = [];
  const recorded: unknown[] = [];
  return {
    reads,
    recorded,
    deps: {
      turns: {
        cursor: () => 'from-here',
        record: async (_ref: unknown, found: unknown[]) => {
          recorded.push(...found);
        },
      },
      read: async (_ref: unknown, cursor: string | null, limit?: number) => {
        reads.push([cursor, limit]);
        return {
          kind: 'completed' as const,
          value: {
            ok: true,
            value: { turns: Array.from({ length: turns }, (_, index) => fact(`t${index}`)) },
          },
        };
      },
    },
  };
}

describe('catchUpWorkerTurns', () => {
  test('one read per worker, from its cursor, up to the cap', async () => {
    const { deps, reads, recorded } = reader(3);
    expect(await catchUpWorkerTurns(ref, deps as never)).toBe(true);
    expect(reads).toEqual([['from-here', 500]]);
    expect(recorded).toHaveLength(3);
  });

  test('a transcript that is gone counts as caught up, not as a failure', async () => {
    const { deps } = reader(0);
    const gone = { ok: false, reason: 'not_found', detail: 'No transcript' };
    const read = async () => ({ kind: 'completed' as const, value: gone });
    expect(await catchUpWorkerTurns(ref, { ...deps, read } as never)).toBe(true);
  });

  test('an unreachable worker is tried again', async () => {
    const { deps } = reader(0);
    const down = { ok: false, reason: 'unreachable', detail: 'Offline' };
    const read = async () => ({ kind: 'completed' as const, value: down });
    await expect(catchUpWorkerTurns(ref, { ...deps, read } as never)).rejects.toThrow(
      'unreachable'
    );
  });

  test('a full read is not caught up', async () => {
    const { deps } = reader(500);
    expect(await catchUpWorkerTurns(ref, deps as never)).toBe(false);
  });
});

describe('planTurnCatchUp', () => {
  const worker = { ref, lastActivityAt: 7 };

  test('reads a worker it has not seen', () => {
    expect(planTurnCatchUp([worker], new Map())).toEqual([worker]);
  });

  test('a worker with nothing new costs no read', () => {
    expect(planTurnCatchUp([worker], new Map([[JSON.stringify(ref), 7]]))).toEqual([]);
  });

  test('new activity reads it again', () => {
    expect(
      planTurnCatchUp([{ ref, lastActivityAt: 8 }], new Map([[JSON.stringify(ref), 7]]))
    ).toEqual([{ ref, lastActivityAt: 8 }]);
  });

  test('a worker with no synced activity is always read', () => {
    const unsynced = { ref, lastActivityAt: null };
    expect(planTurnCatchUp([unsynced], new Map([[JSON.stringify(ref), 7]]))).toEqual([unsynced]);
  });
});

describe('catchUpWorkerRefs', () => {
  test('lists each worker of an unfinished todo on an open ask, once', () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec(`INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at)
      VALUES ('open', 's', 't', 'r', 'open', 1, 1), ('shut', 's', 't', 'r', 'done', 1, 1)`);
    const todo = (id: string, ask: string, state: string) =>
      db
        .prepare(
          `INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, created_at, updated_at)
           VALUES (?, ?, 0, 't', 'd', ?, 1, 1)`
        )
        .run(id, ask, state);
    todo('a', 'open', 'doing');
    todo('b', 'open', 'done');
    todo('c', 'shut', 'doing');
    todo('e', 'open', 'removed');
    const send = (id: string, todoId: string, outcome: object | null) =>
      db
        .prepare(
          `INSERT INTO work_delivery_inputs
            (id, todo_id, origin_session_id, target, message, accepted_at, deadline_at, outcome)
           VALUES (?, ?, 'neo', '{}', 'work', 1, 2, ?)`
        )
        .run(id, todoId, outcome && JSON.stringify(outcome));
    db.exec(`INSERT INTO work_sessions (adapter, id, name, status, last_activity_at, updated_at)
      VALUES ('hyperneo', 'worker', 'w', 'idle', 9, 1)`);
    send('d1', 'a', { ref });
    send('d2', 'a', { ref });
    send('d3', 'a', null);
    send('d4', 'b', { ref: { adapter: 'hyperneo', id: 'done' } });
    send('d5', 'c', { ref: { adapter: 'hyperneo', id: 'shut' } });
    send('d6', 'e', { ref: { adapter: 'hyperneo', id: 'removed' } });
    todo('f', 'open', 'doing');
    const bound = { adapter: 'hyperneo', id: 'bound' };
    db.prepare(
      `INSERT INTO neo_todo_sessions (todo_id, target, ref, started_at) VALUES ('f', ?, ?, 5)`
    ).run(JSON.stringify({ verb: 'adopt', ref: bound, boundAt: 5 }), JSON.stringify(bound));
    const delivery = new WorkDeliveryInputRepository(db);
    expect(delivery.catchUpWorkerRefs(2)).toEqual([
      { ref: bound, lastActivityAt: null },
      { ref, lastActivityAt: 9 },
    ]);
    expect(delivery.catchUpWorkerRefs(1)).toEqual([
      { ref: bound, lastActivityAt: null },
      { ref: { adapter: 'hyperneo', id: 'done' }, lastActivityAt: 1 },
      { ref: { adapter: 'hyperneo', id: 'removed' }, lastActivityAt: 1 },
      { ref, lastActivityAt: 9 },
    ]);
    db.close();
  });

  test('a rejected send names its worker by its target', () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    db.exec(`INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at)
      VALUES ('open', 'neo', 'a', 'r', 'open', 1, 1);
      INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, created_at, updated_at)
      VALUES ('a', 'open', 0, 't', 'd', 'blocked', 1, 1)`);
    const rejected = { adapter: 'codex-desktop', id: 'rejected' };
    db.prepare(
      `INSERT INTO work_delivery_inputs
        (id, todo_id, origin_session_id, target, message, accepted_at, deadline_at, outcome)
       VALUES ('d1', 'a', 'neo', ?, 'work', 1, 2, ?)`
    ).run(
      JSON.stringify({ verb: 'send', ref: rejected }),
      JSON.stringify({ failure: 'not_delivered: lost', clientMessageId: 'client-a' })
    );
    expect(new WorkDeliveryInputRepository(db).catchUpWorkerRefs(2)).toEqual([
      { ref: rejected, lastActivityAt: null },
    ]);
    db.close();
  });
});

describe('recordWorkerTurns', () => {
  const worker = { adapter: 'codex-desktop', id: 'worker' };
  function liveTurn(id: string, first = 150_000, last = 190_000) {
    return {
      ...fact(id),
      ended: 'completed',
      inputs: ['input'],
      usage: {
        models: [],
        context: { first, peak: Math.max(first, last), last },
        usageComplete: true,
      },
    };
  }

  function recorder() {
    let cursor: string | null = null;
    const attempts: (string | undefined)[] = [];
    const found: WorkTurnFact[] = [];
    let status: WorkStatus = 'done';
    const deps = {
      liveSince: 2,
      turns: {
        cursor: () => cursor,
        record: async (_ref: WorkRef, turns: readonly WorkTurnFact[]) => {
          cursor = turns.at(-1)!.cursor;
        },
      },
      read: async () => ({
        kind: 'completed' as const,
        value: { ok: true, value: { turns: found } },
      }),
      worker: async () => ({
        status: async () => ({
          ok: true as const,
          value: {
            ref: worker,
            title: 'worker',
            status,
            place: { machine: 'local', name: 'worker' },
            lastActivityAt: 2,
          },
        }),
        compact: async (_ref: WorkRef, _context: WorkCallContext, id?: string) => {
          attempts.push(id);
          return { ok: true as const, value: { compacted: false } };
        },
      }),
    };
    const observe = (...turns: WorkTurnFact[]) => {
      found.splice(0, found.length, ...turns);
      return recordWorkerTurns(worker, deps);
    };
    return {
      attempts,
      observe,
      found,
      deps,
      setStatus: (value: WorkStatus) => {
        status = value;
      },
    };
  }

  test('uses only the latest final context and retries only at a new natural end', async () => {
    const { attempts, observe, deps } = recorder();
    await observe(liveTurn('older'), liveTurn('exact', 140_000, 150_000));
    await observe(liveTurn('reduced', 310_000, 60_000));
    expect(attempts).toEqual([]);
    await observe(liveTurn('growing'));
    await recordWorkerTurns(worker, deps);
    await observe({ ...liveTurn('compaction'), inputs: [] });
    await observe({ ...liveTurn('interrupted'), ended: 'aborted' });
    expect(attempts).toEqual(['growing']);
    await observe(liveTurn('next'));
    expect(attempts).toEqual(['growing', 'next']);
  });

  test('a sweep before the watcher decides once for the latest live turn', async () => {
    const { attempts, found, deps } = recorder();
    found.push({ ...liveTurn('history'), endedAt: 1 }, liveTurn('live'));
    await catchUpWorkerTurns(worker, deps);
    expect(attempts).toEqual(['live']);
    await recordWorkerTurns(worker, deps);
    expect(attempts).toEqual(['live']);
  });

  test('skips incomplete, missing, stale, busy and historical readings', async () => {
    const { attempts, observe, found, deps, setStatus } = recorder();
    const partial = liveTurn('partial');
    partial.usage.usageComplete = false;
    await observe(partial);
    await observe({ ...liveTurn('broken'), complete: false });
    await observe({ ...liveTurn('missing'), usage: undefined });
    const stale = liveTurn('stale');
    await observe({
      ...stale,
      usage: { ...stale.usage, context: { first: 150_000, peak: 310_000 } },
    });
    await observe({ ...liveTurn('history'), endedAt: 1 });
    found.push({ ...liveTurn('catch-up'), endedAt: 1 });
    await catchUpWorkerTurns(worker, deps);
    await recordWorkerTurns(worker, deps);
    setStatus('running');
    await observe(liveTurn('busy'));
    setStatus('done');
    await recordWorkerTurns(worker, deps);
    expect(attempts).toEqual([]);
  });
});
