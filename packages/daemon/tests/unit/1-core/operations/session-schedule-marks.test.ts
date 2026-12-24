import { scheduleAdapters } from '../../helpers/schedule-adapters';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createWorkActivityReadOperation } from '../../../../src/lib/drivers/work-activity';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import {
  createOperationRegistry,
  type OperationCaller,
  type OperationRegistry,
} from '../../../../src/lib/operations/registry';
import { createSessionScheduleOperations } from '../../../../src/lib/scheduler/operations';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway';
import { reserveNeoConversation } from '../../../../src/storage/repositories/neo-conversation-reservation';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';

const neo: OperationCaller = { source: 'mcp', sessionId: 'neo:root', role: 'neo' };
const target = { adapter: 'hyperneo', id: 'worker-1' };

type Page = { cursor: string; marks?: unknown[]; markKinds?: string[] };

describe('createSessionScheduleOperations', () => {
  let db: Database;
  let notified: string[];
  let scheduler: SessionScheduler;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    reserveNeoConversation(db, 'root', 1);
    notified = [];
    gatewayFor(db).onChanges = (changes) => notified.push(...changes.map(({ table }) => table));
    scheduler = new SessionScheduler(db, new JobQueueRepository(db), {
      notifyChange: (table) => notified.push(table),
    });
  });
  afterEach(() => db.close());

  const call = async (registry: OperationRegistry, name: string, input: unknown, caller = neo) => {
    const outcome = await invokeOperation(registry, name, input, caller);
    return (outcome.kind === 'completed' ? outcome.value : outcome) as {
      schedule: { id: string };
    };
  };
  const read = async (input: { cursor?: string }) => {
    const operation = createWorkActivityReadOperation(() => db);
    return (await operation.execute(
      operation.inputSchema.parse({ ...input, marks: true }) as never,
      { source: 'rpc' } as never
    )) as Page;
  };

  test('direct reminders require their current local owner and overdue confirmation', async () => {
    const registry = createOperationRegistry(
      createSessionScheduleOperations(scheduler, scheduleAdapters)
    );
    const human: OperationCaller = { source: 'rpc', principal: 'local' };
    const root = { adapter: 'hyperneo', id: 'neo:root' };
    const at = Date.now() - 60000;
    const { cursor } = await read({});
    const create = (id: string, createdBySession: string | null, destination = root) =>
      scheduler.create(
        {
          target: destination,
          createdBySession,
          sourceKind: 'direct_reminder',
          sourceId: id,
          note: 'Call back',
          cadence: { kind: 'once', at },
        },
        at - 60000
      );
    const valid = create('local', root.id);
    const remote = { ...root, daemon: 'remote' };
    const invalid = [
      create('foreign', 'neo:other', { ...root, id: 'neo:other' }),
      create('conflict', root.id, target),
      create('remote', root.id, remote),
      create('missing', null),
    ];
    const list = (input: unknown) => call(registry, 'schedule.session.list', input, human);
    expect(await list({ scope: 'owner', target: root })).toMatchObject({
      schedules: [{ id: valid.id }],
    });
    expect(await list({})).toMatchObject({ schedules: [] });
    expect(await list({ target: root })).toMatchObject({ schedules: [] });
    expect((await read({ cursor })).marks).toContainEqual({
      kind: 'schedule.changed',
      at: expect.any(Number),
      scheduleId: valid.id,
      target: root,
      ownerSessionId: root.id,
    });
    const missing = { ok: false, reason: 'not_found: no such schedule.' };
    for (const row of invalid) {
      for (const op of ['runs', 'pause', 'delete']) {
        expect(
          await call(registry, 'schedule.session.' + op, { scheduleId: row.id }, human)
        ).toMatchObject(missing);
      }
    }
    const input = { scheduleId: valid.id };
    expect(
      await call(registry, 'schedule.session.runs', input, { ...neo, sessionId: 'neo:other' })
    ).toMatchObject(missing);
    expect(await call(registry, 'schedule.session.pause', input, human)).toMatchObject({
      ok: true,
    });
    expect(await call(registry, 'schedule.session.resume', input, human)).toMatchObject({
      ok: false,
      overdueAt: at,
    });
    expect(
      await call(registry, 'schedule.session.resume', { ...input, confirmOverdueAt: at }, human)
    ).toMatchObject({ ok: true });
  });

  test('a remote reminder retains the full delivery target on its activity mark', async () => {
    const registry = createOperationRegistry(
      createSessionScheduleOperations(scheduler, scheduleAdapters)
    );
    const remote = { ...target, daemon: 'remote' };
    const { cursor } = await read({});
    const { schedule } = await call(registry, 'schedule.session.create', {
      target: remote,
      cadence: { kind: 'every', everyMs: 3_600_000 },
      note: 'Check the remote report.',
    });

    const page = await read({ cursor });
    expect(page.marks).toContainEqual({
      kind: 'schedule.changed',
      at: expect.any(Number),
      scheduleId: schedule.id,
      target: remote,
      ownerSessionId: neo.sessionId,
    });
  });

  test('only local legacy reminders can infer the owner from their target', async () => {
    const registry = createOperationRegistry(
      createSessionScheduleOperations(scheduler, scheduleAdapters)
    );
    const local = { adapter: 'hyperneo', id: 'neo:root' };
    for (const [sourceKind, destination, createdBySession, expected] of [
      ['reminder', local, null, { ownerSessionId: local.id }],
      ['reminder', { ...local, daemon: 'remote' }, null, {}],
      ['reminder', local, 'worker', {}],
      ['self_wake', local, local.id, {}],
    ] as const) {
      const { id } = scheduler.create({
        sourceKind,
        sourceId: crypto.randomUUID(),
        target: destination,
        createdBySession,
        cadence: { kind: 'every', everyMs: 60000 },
        note: 'Check progress',
      });
      const { cursor } = await read({});
      expect(
        await call(
          registry,
          'schedule.session.pause',
          { scheduleId: id },
          { source: 'rpc', principal: 'local' }
        )
      ).toMatchObject({
        ok: true,
        schedule: { id, status: 'paused' },
      });
      expect((await read({ cursor })).marks).toEqual([
        {
          kind: 'schedule.changed',
          at: expect.any(Number),
          scheduleId: id,
          target: destination,
          ...expected,
        },
      ]);
    }
  });

  test('creating, pausing, resuming and deleting a schedule each mark it on the activity stream', async () => {
    const registry = createOperationRegistry(
      createSessionScheduleOperations(scheduler, scheduleAdapters)
    );
    let page = await read({});
    expect(page.markKinds).toEqual(['desktop', 'goal', 'schedule']);
    const changed = async (action: () => Promise<unknown>, scheduleId?: string) => {
      notified = [];
      const result = await action();
      const id = scheduleId ?? (result as { schedule: { id: string } }).schedule.id;
      page = await read({ cursor: page.cursor });
      expect(page.marks).toEqual([
        {
          kind: 'schedule.changed',
          at: expect.any(Number),
          scheduleId: id,
          target,
          ownerSessionId: neo.sessionId,
        },
      ]);
      expect(notified).toContain('activity_marks');
      return id;
    };

    const id = await changed(() =>
      call(registry, 'schedule.session.create', {
        target,
        cadence: { kind: 'every', everyMs: 3_600_000 },
        note: 'Check the release.',
      })
    );
    await changed(() => call(registry, 'schedule.session.pause', { scheduleId: id }), id);
    await changed(() => call(registry, 'schedule.session.resume', { scheduleId: id }), id);
    await changed(() => call(registry, 'schedule.session.delete', { scheduleId: id }), id);
    expect(scheduler.repo.get(id)).toBeNull();
  });
});
