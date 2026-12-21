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

  test('a remote reminder retains the full delivery target on its activity mark', async () => {
    const registry = createOperationRegistry(createSessionScheduleOperations(scheduler));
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
    const registry = createOperationRegistry(createSessionScheduleOperations(scheduler));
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
        nudgeEvery: 1,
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
    const registry = createOperationRegistry(createSessionScheduleOperations(scheduler));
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
