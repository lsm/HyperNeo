import { scheduleAdapters } from '../../helpers/schedule-adapters';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { SessionRepository } from '../../../../src/storage/repositories/session-repository';
import { createTestSession } from '../../../helpers/database';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules';
import { createSessionScheduleFire } from '../../../../src/lib/scheduler/session-schedule-fire';
import { createSessionScheduleOperations } from '../../../../src/lib/scheduler/operations';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import { createOperationRegistry } from '../../../../src/lib/operations/registry';
import type { WorkStatus } from '../../../../src/lib/drivers/types';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';

describe('one-shot reminder cadence', () => {
  let db: Database;
  let scheduler: SessionScheduler;
  let jobs: JobQueueRepository;
  let status: WorkStatus;
  let sent: string[];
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
    sent = [];
  });
  afterEach(() => {
    clock.mockRestore();
    db.close();
  });
  const operations = () => createSessionScheduleOperations(scheduler, scheduleAdapters);
  const create = async (at: number) => {
    const outcome = await invokeOperation(
      createOperationRegistry(operations()),
      'schedule.session.create',
      {
        target: { adapter: 'hyperneo', id: 'recipient' },
        cadence: { kind: 'once', at },
        note: 'Call the venue',
      },
      { source: 'internal', role: 'neo' }
    );
    return (outcome.kind === 'completed' ? outcome.value : outcome) as Record<string, any>;
  };
  const fire = async (id: string) => {
    const row = scheduler.repo.get(id)!;
    now = row.nextRunAt!;
    return createSessionScheduleFire({
      scheduler,
      status: async () => status,
      deliver: async (_schedule, _messageId, text) => {
        sent.push(text);
      },
    })(jobs.getJob(row.pendingJobId!)!);
  };
  const pending = (id: string) =>
    jobs.listActiveByPayload('sessionSchedule.fire', { scheduleId: id }).map((job) => job.id);

  test('delivers exactly one message at its time and then the schedule is done', async () => {
    const at = now + 3_600_000;
    const created = await create(at);
    expect(created).toMatchObject({ ok: true, schedule: { nextRunAt: at } });
    const id = created.schedule.id;
    const due = pending(id);

    expect(await fire(id)).toEqual({ outcome: 'fired' });

    expect(sent).toEqual(['Call the venue']);
    expect(scheduler.repo.get(id)).toMatchObject({
      status: 'done',
      pendingJobId: null,
      nextRunAt: null,
    });
    expect(pending(id)).toEqual(due);
  });

  test('a busy target gets the reminder once it is free, not dropped', async () => {
    const created = await create(now + 60_000);
    const id = created.schedule.id;
    status = 'running';

    expect(await fire(id)).toEqual({ outcome: 'skipped_busy' });
    expect(scheduler.repo.get(id)).toMatchObject({ status: 'active' });
    expect(sent).toEqual([]);

    status = 'done';
    expect(await fire(id)).toEqual({ outcome: 'fired' });
    expect(sent).toEqual(['Call the venue']);
    expect(scheduler.repo.get(id)?.status).toBe('done');
  });

  test('a busy retry keeps the original delivery key and rejects replay after scheduler reconstruction', async () => {
    const at = now + 60_000;
    const created = await create(at);
    const id: string = created.schedule.id;
    const original = jobs.getJob(scheduler.repo.get(id)!.pendingJobId!)!;
    status = 'running';
    expect(await fire(id)).toEqual({ outcome: 'skipped_busy' });

    scheduler = new SessionScheduler(db, jobs);
    const retry = jobs.getJob(scheduler.repo.get(id)!.pendingJobId!)!;
    expect(retry.id).not.toBe(original.id);
    expect(retry.runAt).toBeGreaterThan(at);
    now = retry.runAt;
    const deliveries: string[] = [];
    const dispatch = createSessionScheduleFire({
      scheduler,
      status: async () => 'done',
      deliver: async (_schedule, messageId) => {
        deliveries.push(messageId);
      },
    });

    expect(await dispatch(original)).toEqual({ outcome: 'superseded' });
    expect(deliveries).toEqual([]);
    expect(await dispatch(retry)).toEqual({ outcome: 'fired' });
    expect(await dispatch(retry)).toEqual({ outcome: 'superseded' });
    const key = `schedule:${id}:${at}`;
    expect(deliveries).toEqual([key]);
    expect(
      db
        .prepare(
          'SELECT period_at, due_at FROM session_schedule_runs WHERE schedule_id = ? ORDER BY id'
        )
        .all(id)
    ).toEqual([
      { period_at: at, due_at: at },
      { period_at: at, due_at: retry.runAt },
    ]);
    expect(scheduler.repo.listRuns(id, 10)).toMatchObject([
      { dueAt: retry.runAt, outcome: 'fired', messageId: key },
      { dueAt: at, outcome: 'skipped_busy', messageId: null },
    ]);
  });

  test('a claim lost before start cannot mark a run or query the target', async () => {
    const at = now + 60_000;
    const created = await create(at);
    const id: string = created.schedule.id;
    now = at;
    const [first] = jobs.dequeue('sessionSchedule.fire');
    expect(first.claimToken).toBeTruthy();
    expect(jobs.requeue(first.id, at, first.claimToken)).toBeTruthy();
    const [current] = jobs.dequeue(first.queue);
    expect(current.id).toBe(first.id);
    expect(current.claimToken).not.toBe(first.claimToken);
    const before = scheduler.repo.get(id);
    let checks = 0;
    const dispatch = createSessionScheduleFire({
      scheduler,
      status: async () => {
        checks++;
        return 'done';
      },
      deliver: async (_schedule, messageId) => {
        sent.push(messageId);
      },
    });

    expect(await dispatch(first)).toEqual({ outcome: 'superseded' });
    expect(scheduler.repo.get(id)).toEqual(before);
    expect(checks).toBe(0);
    expect(sent).toEqual([]);
    expect(await dispatch(current)).toEqual({ outcome: 'fired' });
    expect(checks).toBe(1);
    expect(sent).toEqual([`schedule:${id}:${at}`]);
    expect(scheduler.repo.get(id)?.lastRunAt).toBe(at);
  });

  test('a job reclaimed during status lookup can only deliver through the new claim', async () => {
    const at = now + 60_000;
    const created = await create(at);
    const id: string = created.schedule.id;
    now = at;
    const [first] = jobs.dequeue('sessionSchedule.fire');
    expect(first.claimToken).toBeTruthy();
    let current = first;
    const dispatch = createSessionScheduleFire({
      scheduler,
      status: async () => {
        if (current === first) {
          expect(jobs.requeue(first.id, now, first.claimToken)).toBeTruthy();
          [current] = jobs.dequeue(first.queue);
        }
        return 'done';
      },
      deliver: async (_schedule, messageId) => {
        sent.push(messageId);
      },
    });

    expect(await dispatch(first)).toEqual({ outcome: 'superseded' });
    expect(current.id).toBe(first.id);
    expect(current.claimToken).not.toBe(first.claimToken);
    expect(sent).toEqual([]);
    expect(scheduler.repo.listRuns(id, 10)).toEqual([]);
    expect(await dispatch(current)).toEqual({ outcome: 'fired' });
    expect(sent).toEqual([`schedule:${id}:${at}`]);
    expect(scheduler.repo.listRuns(id, 10)).toHaveLength(1);
  });

  test('a stale busy result cannot replace the new claim with a retry', async () => {
    const at = now + 60_000;
    const created = await create(at);
    const id: string = created.schedule.id;
    now = at;
    const [first] = jobs.dequeue('sessionSchedule.fire');
    expect(first.claimToken).toBeTruthy();
    let current = first;
    const dispatch = createSessionScheduleFire({
      scheduler,
      status: async () => {
        if (current !== first) return 'done';
        expect(jobs.requeue(first.id, now, first.claimToken)).toBeTruthy();
        [current] = jobs.dequeue(first.queue);
        return 'running';
      },
      deliver: async (_schedule, messageId) => {
        sent.push(messageId);
      },
    });

    expect(await dispatch(first)).toEqual({ outcome: 'superseded' });
    expect(current.claimToken).not.toBe(first.claimToken);
    expect(scheduler.repo.get(id)).toMatchObject({ pendingJobId: first.id, nextRunAt: at });
    expect(pending(id)).toEqual([first.id]);
    expect(scheduler.repo.listRuns(id, 10)).toEqual([]);
    expect(await dispatch(current)).toEqual({ outcome: 'fired' });
    expect(sent).toEqual([`schedule:${id}:${at}`]);
    expect(scheduler.repo.listRuns(id, 10)).toMatchObject([{ outcome: 'fired' }]);
  });

  test('a time in the past is refused', async () => {
    expect(await create(now - 1)).toEqual({
      ok: false,
      reason: 'invalid_cadence: a one-shot time must be in the future.',
    });
  });

  test('the description says when each cadence delivers', () => {
    const description = operations().find(
      (operation) => operation.name === 'schedule.session.create'
    )?.description;
    expect(description).toContain('every and cron deliver at each due time');
    expect(description).toContain('once waits while the target is busy');
  });
});
