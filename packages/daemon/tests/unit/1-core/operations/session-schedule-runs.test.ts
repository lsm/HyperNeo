import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { reserveNeoConversation } from '../../../../src/storage/repositories/neo-conversation-reservation';
import { SessionRepository } from '../../../../src/storage/repositories/session-repository';
import { createTestSession } from '../../../helpers/database';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules';
import { createSessionScheduleFire } from '../../../../src/lib/scheduler/session-schedule-fire';
import { createSessionScheduleOperations } from '../../../../src/lib/scheduler/operations';
import { NEO_RARE_OPERATION_NAMES } from '../../../../src/lib/operations/neo-discovery';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry';
import type { WorkStatus } from '../../../../src/lib/drivers/types';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { SessionScheduleRunWriter } from '../../../../src/storage/repositories/session-schedule-run-write';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';

describe('schedule.session.runs', () => {
  let db: Database;
  let scheduler: SessionScheduler;
  let jobs: JobQueueRepository;
  let status: WorkStatus | 'not_found';
  let gone: boolean;
  let clock: ReturnType<typeof spyOn>;
  let now: number;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    new SessionRepository(db).createSession(createTestSession('recipient'));
    jobs = new JobQueueRepository(db);
    scheduler = new SessionScheduler(db, jobs);
    now = Date.now();
    clock = spyOn(Date, 'now').mockImplementation(() => now);
    status = 'done';
    gone = false;
    scheduler.registerSource({
      kind: 'goal',
      facts: async () => (gone ? null : { digest: 'a', summary: 'Goal changed' }),
      message: (_id, change) => change.summary,
    });
  });
  afterEach(() => {
    clock.mockRestore();
    db.close();
  });
  const create = (sourceId: string) =>
    scheduler.create({
      target: { adapter: 'hyperneo', id: 'recipient' },
      sourceKind: 'goal',
      sourceId,
      note: 'Read the checklist',
      cadence: { kind: 'every', everyMs: 60000 },
      nudgeEvery: 1,
      createdBySession: null,
    });
  const fire = async (id: string) => {
    const row = scheduler.repo.get(id)!;
    now = row.nextRunAt!;
    await createSessionScheduleFire({
      scheduler,
      status: async () => status,
      deliver: async () => {},
    })(jobs.getJob(row.pendingJobId!)!);
    return row.nextRunAt!;
  };
  const coordinator: OperationCaller = { source: 'mcp', role: 'neo', sessionId: 'neo:root' };
  const runs = async (
    scheduleId: string,
    limit?: number,
    caller = coordinator,
    unfiredOnly?: true
  ) => {
    const outcome = await invokeOperation(
      createOperationRegistry(createSessionScheduleOperations(scheduler)),
      'schedule.session.runs',
      { scheduleId, limit, unfiredOnly },
      caller
    );
    return outcome.kind === 'completed' ? outcome.value : outcome;
  };

  test('filters successful handoffs before limiting the history', async () => {
    const row = create('history');
    scheduler.repo.recordRun(row, 'failed', null, now);
    scheduler.repo.recordRun(
      { ...row, nextRunAt: row.nextRunAt! + 60000 },
      'fired',
      'ordinary-todo',
      now + 1
    );
    expect(await runs(row.id, 1)).toMatchObject({ ok: true, runs: [{ outcome: 'fired' }] });
    expect(await runs(row.id, 1, coordinator, true)).toMatchObject({
      ok: true,
      runs: [{ outcome: 'failed' }],
    });
  });

  test('owned history requires both the current conversation and its caller', async () => {
    const reminder = (sourceId: string, createdBySession: string | null) =>
      scheduler.create({
        target: { adapter: 'hyperneo', id: 'neo:root' },
        sourceKind: 'reminder',
        sourceId,
        note: 'Read the report',
        cadence: { kind: 'every', everyMs: 60000 },
        nudgeEvery: 1,
        createdBySession,
      });
    const human: OperationCaller = { source: 'rpc', principal: 'local' };
    const legacy = reminder('local', null);
    const incoming = reminder('incoming', 'neo:other');
    const unowned = reminder('unowned', 'worker');
    const missing = { ok: false, reason: 'not_found: no such schedule.' };
    expect(await runs(legacy.id, 1, human)).toEqual(missing);
    reserveNeoConversation(db, 'root', 1);
    expect(await runs(legacy.id, 1, human)).toEqual({ ok: true, runs: [] });
    expect(await runs(incoming.id, 1, human)).toEqual(missing);
    expect(await runs(unowned.id)).toEqual(missing);
    expect(await runs(unowned.id, 1, human)).toEqual({ ok: true, runs: [] });
    for (const caller of [
      { ...coordinator, sessionId: 'neo:other' },
      { ...coordinator, sessionId: undefined },
      { ...coordinator, cloneSessionId: 'neo:clone:helper' },
    ]) {
      expect(await runs(legacy.id, 1, caller)).toEqual(missing);
    }
    expect(await runs(incoming.id, 1, { ...coordinator, sessionId: 'neo:other' })).toEqual(missing);
  });

  test('reminders with the same target and note keep separate delivery histories', async () => {
    const reminder = (sourceId: string) =>
      scheduler.create({
        target: { adapter: 'hyperneo', id: 'recipient' },
        sourceKind: 'reminder',
        sourceId,
        note: 'Check the report',
        cadence: { kind: 'every', everyMs: 60000 },
        nudgeEvery: 1,
        createdBySession: 'neo:root',
      });
    reserveNeoConversation(db, 'root', 1);
    const first = reminder('first');
    const second = reminder('second');
    const dueAt = await fire(first.id);
    status = 'running';
    const busyAt = await fire(second.id);

    expect(await runs(first.id)).toEqual({
      ok: true,
      runs: [
        {
          dueAt,
          firedAt: dueAt,
          outcome: 'fired',
          skipReason: null,
          messageId: `schedule:${first.id}:${dueAt}`,
        },
      ],
    });
    expect(await runs(second.id)).toEqual({
      ok: true,
      runs: [
        {
          dueAt: busyAt,
          firedAt: busyAt,
          outcome: 'skipped_busy',
          skipReason: 'busy',
          messageId: null,
        },
      ],
    });
  });

  test('a one-shot retry exposes its original period even when the first attempt is off the page', async () => {
    reserveNeoConversation(db, 'root', 1);
    const at = now + 60_000;
    const { id } = scheduler.create({
      target: { adapter: 'hyperneo', id: 'recipient' },
      sourceKind: 'reminder',
      sourceId: 'once',
      note: 'Check the report',
      cadence: { kind: 'once', at },
      nudgeEvery: 1,
      createdBySession: 'neo:root',
    });
    status = 'running';
    await fire(id);
    status = 'done';
    const retry = await fire(id);

    expect(retry).toBeGreaterThan(at);
    const delivered = { periodAt: at, dueAt: retry, outcome: 'fired' };
    expect(await runs(id, 1)).toMatchObject({ ok: true, runs: [delivered] });
    expect(await runs(id)).toMatchObject({
      ok: true,
      runs: [delivered, { periodAt: at, dueAt: at, outcome: 'skipped_busy' }],
    });
  });

  test('a limit returns only the newest runs', async () => {
    const row = create('limited');
    await fire(row.id);
    const second = await fire(row.id);
    const third = await fire(row.id);

    const reply = (await runs(row.id, 2)) as { runs: { dueAt: number }[] };

    expect(reply.runs.map((run) => run.dueAt)).toEqual([third, second]);
  });

  test('a send that lands while the schedule is paused still leaves one fired run', async () => {
    const row = create('paused-mid-send');
    const due = row.nextRunAt!;
    now = due;
    const job = jobs.getJob(row.pendingJobId!)!;
    const sent: string[] = [];
    const handler = createSessionScheduleFire({
      scheduler,
      status: async () => status,
      deliver: async (schedule, messageId) => {
        sent.push(messageId);
        new SessionScheduleRunWriter(db).pause(scheduler.repo.get(schedule.id)!);
      },
    });
    await handler(job);
    await handler(job);

    expect(sent).toEqual([`schedule:${row.id}:${due}`]);
    expect(scheduler.repo.get(row.id)).toMatchObject({ status: 'paused', pendingJobId: null });
    expect(
      jobs
        .listActiveByPayload('sessionSchedule.fire', { scheduleId: row.id })
        .map((pending) => pending.id)
    ).toEqual([]);
    expect(await runs(row.id)).toEqual({
      ok: true,
      runs: [
        {
          dueAt: due,
          firedAt: due,
          outcome: 'fired',
          skipReason: null,
          messageId: `schedule:${row.id}:${due}`,
        },
      ],
    });
  });

  test('every firing leaves one run with its outcome, newest first', async () => {
    const row = create('kept');
    const fired = await fire(row.id);
    const unchanged = await fire(row.id);
    status = 'running';
    const busy = await fire(row.id);
    status = 'needs_you';
    const needsYou = await fire(row.id);
    status = 'not_found';
    const targetGone = await fire(row.id);

    expect(await runs(row.id)).toEqual({
      ok: true,
      runs: [
        {
          dueAt: targetGone,
          firedAt: targetGone,
          outcome: 'target_gone',
          skipReason: null,
          messageId: null,
        },
        {
          dueAt: needsYou,
          firedAt: needsYou,
          outcome: 'skipped_needs_you',
          skipReason: 'needs_you',
          messageId: null,
        },
        {
          dueAt: busy,
          firedAt: busy,
          outcome: 'skipped_busy',
          skipReason: 'busy',
          messageId: null,
        },
        {
          dueAt: unchanged,
          firedAt: unchanged,
          outcome: 'skipped_unchanged',
          skipReason: 'unchanged',
          messageId: null,
        },
        {
          dueAt: fired,
          firedAt: fired,
          outcome: 'fired',
          skipReason: null,
          messageId: `schedule:${row.id}:${fired}`,
        },
      ],
    });
  });

  test('a firing whose source is gone leaves a run', async () => {
    const row = create('removed');
    gone = true;
    const due = await fire(row.id);

    expect(await runs(row.id)).toEqual({
      ok: true,
      runs: [
        { dueAt: due, firedAt: due, outcome: 'source_gone', skipReason: null, messageId: null },
      ],
    });
  });

  test('an unknown schedule is refused', async () => {
    expect(await runs('missing')).toEqual({ ok: false, reason: 'not_found: no such schedule.' });
  });

  test('the Neo catalog names the operation', () => {
    expect(NEO_RARE_OPERATION_NAMES as readonly string[]).toContain('schedule.session.runs');
  });
});
