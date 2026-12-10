import { describe, expect, test } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat';
import { createTables, runMigrations } from '../../../../src/storage/schema';
import { EventEmitter } from 'node:events';
import {
  createWorkActivityReadOperation,
  startWorkActivityPublish,
} from '../../../../src/lib/drivers/work-activity';
import { ChangeRecorder } from '../../../../src/storage/db-gateway/db-op';
import { recordWorkDeliveryOutcome } from '../../../../src/storage/repositories/work-delivery-input-repository';

function database() {
  const db = new Database(':memory:');
  createTables(db);
  runMigrations(db, () => {});
  db.prepare(
    `INSERT INTO neo_session_bindings (session_id, kind) VALUES ('neo:main', 'neo')`
  ).run();
  return db;
}

function state(db: Database, seq: number, id: string, updatedAt: number, status = 'running') {
  db.prepare(
    `INSERT INTO work_sessions (adapter, id, name, status, archived, last_activity_at, updated_at, change_seq)
     VALUES ('codex-desktop', ?1, ?2, ?3, 0, ?4, ?4, ?5)
     ON CONFLICT (adapter, id) DO UPDATE SET status = ?3, updated_at = ?4, change_seq = ?5`
  ).run(id, `Task ${id}`, status, updatedAt, seq);
}

function message(db: Database, from: string, to: string, at: number, text: string, kind?: string) {
  db.prepare(
    `INSERT INTO neo_session_messages (conversation_id, message_id, from_session, from_name,
       to_session, to_name, text, created_at, kind, report_kind)
     VALUES ('main', ?, ?, 'From', ?, 'To', ?, ?, 'session', ?)`
  ).run(crypto.randomUUID(), from, to, text, new Date(at).toISOString(), kind ?? null);
}

function delivery(db: Database, seq: number | null, at: number, outcome: object, text = 'go') {
  db.prepare(
    `INSERT INTO work_delivery_inputs (id, origin_session_id, target, message, accepted_at,
       deadline_at, outcome, observed_at, change_seq)
     VALUES (?, 'neo:main', '{"verb":"send"}', ?, ?, ?, ?, ?, ?)`
  ).run(crypto.randomUUID(), text, at - 1, at + 30_000, JSON.stringify(outcome), at, seq);
}

type Page = {
  events: { kind: string; at: number; ref: { id: string }; [key: string]: unknown }[];
  cursor: string;
  snapshot?: true;
  next?: string;
  marks?: Record<string, unknown>[];
  markKinds?: string[];
  more?: boolean;
};

function reader(operation: ReturnType<typeof createWorkActivityReadOperation>) {
  return async (input: { cursor?: string; limit?: number; marks?: boolean }) =>
    (await operation.execute(
      operation.inputSchema.parse(input) as never,
      { source: 'rpc' } as never
    )) as Page;
}

describe('createWorkActivityReadOperation', () => {
  test('opt-in resumes a legacy cursor across mixed and mark-only pages', async () => {
    const db = database();
    const read = reader(createWorkActivityReadOperation(() => db));
    const { cursor } = await read({});
    expect(await read({ marks: true })).toMatchObject({
      marks: [],
      markKinds: ['desktop', 'goal', 'schedule'],
      more: false,
    });
    state(db, 1, 'a', 200);
    db.exec(`INSERT INTO activity_marks (kind, key, owner, change_seq, at) VALUES
      ('desktop', 'worker-a', NULL, 1, 100), ('goal', 'goal-a', NULL, 2, 300),
      ('schedule', 'schedule-a', '{"adapter":"hyperneo","id":"session-a"}', 3, 400)`);

    const mixed = await read({ cursor, marks: true, limit: 2 });
    expect(mixed.events.map((event) => event.ref.id)).toEqual(['a']);
    expect(mixed.marks).toEqual([{ kind: 'desktop.changed', worker: 'worker-a', at: 100 }]);
    expect(mixed.more).toBe(true);

    const rest = await read({ cursor: mixed.cursor, marks: true, limit: 2 });
    expect(rest.events).toEqual([]);
    expect(rest.marks).toEqual([
      { kind: 'goal.changed', goalId: 'goal-a', at: 300 },
      {
        kind: 'schedule.changed',
        scheduleId: 'schedule-a',
        target: { adapter: 'hyperneo', id: 'session-a' },
        at: 400,
      },
    ]);
    expect(rest.more).toBe(false);
    const legacy = await read({ cursor });
    expect(Object.keys(legacy).sort()).toEqual(['cursor', 'events']);
    expect(legacy.events).toEqual(mixed.events);

    const baseline = await read({ marks: true });
    expect(baseline.marks).toEqual([]);
    expect(await read({ cursor: baseline.cursor, marks: true })).toMatchObject({
      events: [],
      marks: [],
      more: false,
    });
  });

  test('a snapshot pages every row under one baseline and the resume replays rows changed meanwhile', async () => {
    const db = database();
    state(db, 1, 'a', 100);
    state(db, 2, 'b', 200);
    state(db, 3, 'c', 300);
    const read = reader(createWorkActivityReadOperation(() => db));

    const first = await read({ limit: 2 });
    expect(first.snapshot).toBe(true);
    expect(first.events.map((event) => event.ref.id)).toEqual(['a', 'b']);
    expect(first.next).toBeString();

    state(db, 4, 'a', 400, 'done');
    const second = await read({ cursor: first.next, limit: 2 });
    expect(second.events.map((event) => event.ref.id)).toEqual(['c']);
    expect(second.next).toBeUndefined();
    expect(second.cursor).toBe(first.cursor);

    const resumed = await read({ cursor: second.cursor, limit: 10 });
    expect(resumed.snapshot).toBeUndefined();
    expect(resumed.events).toEqual([
      expect.objectContaining({
        kind: 'work.state',
        ref: { adapter: 'codex-desktop', id: 'a' },
        status: 'done',
      }),
    ]);
  });

  test('a source whose at runs backwards stays in position order', async () => {
    const db = database();
    const read = reader(createWorkActivityReadOperation(() => db));
    const { cursor } = await read({});
    state(db, 1, 'late', 500);
    state(db, 2, 'early', 100);
    message(db, 'worker-1', 'neo:main', 300, 'status');

    const page = await read({ cursor, limit: 10 });
    expect(page.events.map((event) => [event.kind, event.ref.id])).toEqual([
      ['work.message', 'worker-1'],
      ['work.state', 'late'],
      ['work.state', 'early'],
    ]);
  });

  test('ties break by source name and failed deliveries never appear', async () => {
    const db = database();
    const read = reader(createWorkActivityReadOperation(() => db));
    const { cursor } = await read({});
    state(db, 1, 'w', 100);
    message(db, 'neo:main', 'codex-desktop:w', 100, 'hello');
    delivery(db, null, 100, { failure: 'not_found' });
    delivery(db, 1, 100, { ref: { adapter: 'codex-desktop', id: 'w' }, queued: true });

    const page = await read({ cursor, limit: 10 });
    expect(page.events).toEqual([
      expect.objectContaining({
        kind: 'work.message',
        ref: { adapter: 'codex-desktop', id: 'w' },
        queued: true,
        toName: 'Task w',
      }),
      expect.objectContaining({
        kind: 'work.message',
        ref: { adapter: 'codex-desktop', id: 'w' },
        from: 'neo:main',
      }),
      expect.objectContaining({ kind: 'work.state', ref: { adapter: 'codex-desktop', id: 'w' } }),
    ]);
  });

  test('a queued message that is dropped later reaches clients on either side of it', async () => {
    const db = database();
    const read = reader(createWorkActivityReadOperation(() => db));
    const before = (await read({})).cursor;
    const ref = { adapter: 'codex-desktop', id: 'w' };
    state(db, 1, 'w', 100);
    delivery(db, 1, 100, {
      ref,
      queued: true,
      delivery: { delivered: false, queuedSubmissionId: 'q' },
    });
    const queued = await read({ cursor: before });
    expect(queued.events[0]).toMatchObject({ kind: 'work.message', queued: true });

    const { id } = db.prepare('SELECT id FROM work_delivery_inputs').get() as { id: string };
    const changes = new ChangeRecorder();
    recordWorkDeliveryOutcome.run(
      db,
      {
        id,
        outcome: { failure: 'not_delivered: dropped', reason: 'not_delivered', notSent: true },
        now: 200,
        replacesQueued: true,
      },
      changes
    );
    expect(changes.changes).toHaveLength(1);
    const corrected = {
      kind: 'work.message',
      at: 200,
      ref,
      from: 'neo:main',
      to: ref,
      fromName: null,
      toName: 'Task w',
      undelivered: true,
      text: 'go',
    };
    expect((await read({ cursor: queued.cursor })).events).toEqual([corrected]);
    expect((await read({ cursor: before })).events).toContainEqual(corrected);
  });

  test('a page that ends mid-source resumes with the rest, report kind kept and text cut', async () => {
    const db = database();
    const read = reader(createWorkActivityReadOperation(() => db));
    const { cursor } = await read({});
    message(db, 'worker-1', 'neo:main', 100, 'x'.repeat(300), 'done');
    state(db, 1, 'a', 200);
    message(db, 'worker-2', 'neo:main', 300, 'second', 'blocked');

    const first = await read({ cursor, limit: 2 });
    expect(first.events.map((event) => event.ref.id)).toEqual(['worker-1', 'a']);
    expect(first.events[0]).toMatchObject({ reportKind: 'done' });
    expect((first.events[0].text as string).length).toBe(280);

    const rest = await read({ cursor: first.cursor, limit: 2 });
    expect(rest.events).toEqual([
      expect.objectContaining({
        ref: { adapter: 'hyperneo', id: 'worker-2' },
        reportKind: 'blocked',
      }),
    ]);
    expect((await read({ cursor: rest.cursor, limit: 2 })).events).toEqual([]);
  });

  test('an unknown cursor is refused as input', () => {
    const operation = createWorkActivityReadOperation(() => database());
    expect(operation.inputSchema.safeParse({ cursor: 'nope' }).success).toBe(false);
  });
});

describe('startWorkActivityPublish', () => {
  test('each change publishes the events after the last published cursor, continuing from it', async () => {
    const db = database();
    state(db, 1, 'old', 100);
    const changes = new EventEmitter();
    const published: { events: Page['events']; cursor: string; from: string }[] = [];
    const stop = startWorkActivityPublish(
      changes,
      () => db,
      (event) => published.push(event)
    );
    const read = reader(createWorkActivityReadOperation(() => db));
    const baseline = (await read({ limit: 1 })).cursor;
    const settle = async (count: number) => {
      for (let i = 0; i < 50 && published.length < count; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 10));
    };

    changes.emit('change', { tables: ['sessions'] });
    state(db, 2, 'a', 200, 'done');
    changes.emit('change', { tables: ['work_sessions'] });
    await settle(1);
    expect(published).toHaveLength(1);
    expect(published[0].from).toBe(baseline);
    expect(published[0].events).toEqual([
      expect.objectContaining({ kind: 'work.state', ref: { adapter: 'codex-desktop', id: 'a' } }),
    ]);

    message(db, 'worker-1', 'neo:main', 300, 'finished', 'done');
    changes.emit('change', { tables: ['neo_session_messages'] });
    await settle(2);
    expect(published[1].from).toBe(published[0].cursor);
    expect(published[1].events).toEqual([
      expect.objectContaining({ kind: 'work.message', text: 'finished', reportKind: 'done' }),
    ]);
    expect((await read({ cursor: published[1].cursor })).events).toEqual([]);

    await stop();
    state(db, 3, 'a', 400, 'failed');
    changes.emit('change', { tables: ['work_sessions'] });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(published).toHaveLength(2);
  });
});
