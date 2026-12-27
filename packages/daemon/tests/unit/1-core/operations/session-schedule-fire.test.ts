import { SessionRepository } from '../../../../src/storage/repositories/session-repository';
import { createTestSession } from '../../../helpers/database';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules';
import { createSessionScheduleFire } from '../../../../src/lib/scheduler/session-schedule-fire';
import type { WorkStatus } from '../../../../src/lib/drivers/types';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { SessionScheduleRunWriter } from '../../../../src/storage/repositories/session-schedule-run-write';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';
import type { SessionSchedule } from '../../../../src/storage/repositories/session-schedule-repository';

describe('session schedule firing', () => {
  let db: Database;
  let scheduler: SessionScheduler;
  let jobs: JobQueueRepository;
  let status: WorkStatus;
  let gone: boolean;
  let deliveries: { id: string; text: string }[];
  let clock: ReturnType<typeof spyOn>;
  let now: number;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    new SessionRepository(db).createSession(createTestSession('recipient'));
    new SessionRepository(db).createSession(createTestSession('foreign'));
    jobs = new JobQueueRepository(db);
    scheduler = new SessionScheduler(db, jobs);
    now = Date.now();
    clock = spyOn(Date, 'now').mockImplementation(() => now);
    status = 'done';
    gone = false;
    deliveries = [];
    scheduler.registerSource({
      kind: 'goal',
      facts: async () => (gone ? null : { summary: 'Goal changed' }),
    });
  });
  afterEach(() => {
    clock.mockRestore();
    db.close();
  });
  const create = (kind = 'goal') =>
    scheduler.create({
      target: { adapter: 'hyperneo', id: 'recipient' },
      sourceKind: kind,
      sourceId: 'source',
      note: 'Read the checklist',
      cadence: { kind: 'every', everyMs: 60000 },
      createdBySession: null,
    });
  const deps = () => ({
    scheduler,
    status: async () => status,
    deliver: async (_schedule: SessionSchedule, id: string, text: string) => {
      deliveries.push({ id, text });
    },
  });
  const fire = async (id: string) => {
    const row = scheduler.repo.get(id)!;
    now = row.nextRunAt!;
    await createSessionScheduleFire(deps())(jobs.getJob(row.pendingJobId!)!);
    return scheduler.repo.get(id)!;
  };
  test('an unchanged source delivers at every due time and keeps its cadence', async () => {
    const row = create();
    for (let count = 1; count <= 12; count++) {
      const due = scheduler.repo.get(row.id)!.nextRunAt;
      const fired = await fire(row.id);
      expect(fired).toMatchObject({ lastOutcome: 'fired', nextRunAt: now + 60000 });
      expect(deliveries.at(-1)).toEqual({ id: `schedule:${row.id}:${due}`, text: 'Goal changed' });
      expect(deliveries).toHaveLength(count);
    }
  });

  test.each(['running', 'queued', 'stopped', 'needs_you'] as const)(
    '%s skips that time and the next free time delivers',
    async (busy) => {
      const row = create();
      await fire(row.id);
      status = busy;
      for (let i = 1; i <= 4; i++) {
        const skipped = await fire(row.id);
        expect(skipped).toMatchObject({
          lastOutcome: busy === 'needs_you' ? 'skipped_needs_you' : 'skipped_busy',
        });
        expect(skipped.nextRunAt).toBe(now + 60000);
      }
      expect(deliveries).toHaveLength(1);
      status = 'done';
      expect(await fire(row.id)).toMatchObject({ lastOutcome: 'fired' });
      expect(deliveries).toHaveLength(2);
    }
  );

  test('a daily limit sends one notice and records later skips without a message', async () => {
    scheduler.registerSource({
      kind: 'goal',
      dailyRunLimit: () => 1,
      facts: async () => ({ summary: 'Goal changed' }),
    });
    const row = create();
    const first = await fire(row.id);
    const notice = await fire(row.id);
    const silent = await fire(row.id);
    const noticeId = `schedule:${row.id}:${first.nextRunAt}`;
    expect(deliveries).toEqual([
      { id: `schedule:${row.id}:${row.nextRunAt}`, text: 'Goal changed' },
      {
        id: noticeId,
        text: 'This schedule reached its daily run limit of 1; due times are skipped until runs from the last 24 hours age out.',
      },
    ]);
    expect(notice.lastMessageId).toBe(noticeId);
    expect(silent).toMatchObject({ lastMessageId: noticeId, nextRunAt: now + 60000 });
    expect(scheduler.repo.listRuns(row.id, 3)).toMatchObject([
      { outcome: 'skipped_budget', messageId: null },
      { outcome: 'skipped_budget', messageId: noticeId },
      { outcome: 'fired', messageId: deliveries[0].id },
    ]);
  });

  test.each([
    ['confirmed', 'fired'],
    ['unconfirmed', 'skipped_delivery_unconfirmed'],
  ] as const)(
    'a pause during %s delivery keeps the run history without rearming',
    async (delivery, outcome) => {
      const row = create();
      now = row.nextRunAt!;
      const run = createSessionScheduleFire({
        ...deps(),
        deliver: async (schedule, id, text) => {
          deliveries.push({ id, text });
          expect(new SessionScheduleRunWriter(db).pause(schedule)).toBeTruthy();
          return delivery === 'unconfirmed' ? 'unconfirmed' : undefined;
        },
      });
      expect(await run(jobs.getJob(row.pendingJobId!)!)).toEqual({ outcome: 'superseded' });
      const messageId = `schedule:${row.id}:${now}`;
      expect(deliveries).toEqual([{ id: messageId, text: 'Goal changed' }]);
      expect(scheduler.repo.listRuns(row.id, 2)).toMatchObject([{ outcome, messageId }]);
      expect(scheduler.repo.get(row.id)).toMatchObject({
        status: 'paused',
        pendingJobId: null,
        lastOutcome: null,
        lastMessageId: null,
      });
    }
  );

  test('an archived target ends the schedule without mail to Neo', async () => {
    const row = create();
    now = row.nextRunAt!;
    const told: string[] = [];
    const run = createSessionScheduleFire({
      ...deps(),
      status: async () => 'archived',
      tellNeo: async (key) => {
        told.push(key);
        return true;
      },
    });
    expect(await run(jobs.getJob(row.pendingJobId!)!)).toEqual({ outcome: 'target_gone' });
    expect(scheduler.repo.get(row.id)).toMatchObject({ status: 'done', pendingJobId: null });
    expect(told).toEqual([]);
    expect(deliveries).toEqual([]);
  });
  test.each(['done', 'running', 'needs_you', 'stopped', 'archived'])(
    'a schedule whose source no longer exists ends and hands its note to Neo while its target is %s',
    async (targetStatus) => {
      const row = scheduler.create({
        target: { adapter: 'hyperneo', id: 'worker' },
        sourceKind: 'reminder',
        sourceId: 'worker',
        note: 'Check the rollout',
        cadence: { kind: 'every', everyMs: 60000 },
        createdBySession: null,
      });
      jobs.deleteJob(row.pendingJobId!);
      expect(scheduler.recover(now)).toBe(1);
      const due = scheduler.repo.get(row.id)!;
      now = due.nextRunAt!;
      const told: string[][] = [];
      const run = createSessionScheduleFire({
        ...deps(),
        status: async () => targetStatus,
        tellNeo: async (...args) => {
          told.push(args);
          return true;
        },
      });
      expect(await run(jobs.getJob(due.pendingJobId!)!)).toEqual({ outcome: 'source_gone' });
      expect(scheduler.repo.get(row.id)).toMatchObject({
        status: 'done',
        pendingJobId: null,
        lastOutcome: 'source_gone',
      });
      expect(told).toEqual([
        [`schedule-ended:${row.id}`, expect.stringContaining('Check the rollout')],
      ]);
      expect(deliveries).toEqual([]);
      expect(scheduler.recover(now)).toBe(0);
    }
  );
  test.each([
    ['one-time', 'has no conversation yet', { kind: 'once', at: 1060000 }],
    ['one-time', 'cannot be reached', { kind: 'once', at: 1060000 }],
    ['interval', 'has no conversation yet', { kind: 'every', everyMs: 7 * 86_400_000 }],
    ['interval', 'cannot be reached', { kind: 'every', everyMs: 7 * 86_400_000 }],
    ['yearly', 'has no conversation yet', { kind: 'cron', cron: '0 9 1 1 *', timezone: 'UTC' }],
    ['yearly', 'cannot be reached', { kind: 'cron', cron: '0 9 1 1 *', timezone: 'UTC' }],
  ] as const)(
    'an ending %s schedule tries again after a minute, then daily, while Neo %s',
    async (_name, why, cadence) => {
      const refuse = async (): Promise<boolean> => {
        if (why === 'cannot be reached') throw new Error('mailbox unavailable');
        return false;
      };
      const row = scheduler.create({
        target: { adapter: 'codex-desktop', id: 'thread' },
        sourceKind: 'removed_source',
        sourceId: 'archived',
        note: 'Check the rollout',
        cadence,
        createdBySession: null,
      });
      const run = (tell: () => Promise<boolean>) => {
        const due = scheduler.repo.get(row.id)!;
        now = due.nextRunAt!;
        return createSessionScheduleFire({
          ...deps(),
          status: async () => 'archived',
          tellNeo: tell,
        })(jobs.getJob(due.pendingJobId!)!);
      };
      for (let attempt = 0; attempt < 5; attempt++) {
        await run(refuse);
        expect(scheduler.repo.get(row.id)).toMatchObject({
          status: 'active',
          nextRunAt: now + (attempt === 0 ? 60_000 : 86_400_000),
          pendingJobId: expect.any(String),
        });
      }
      expect(await run(async () => true)).toEqual({ outcome: 'source_gone' });
      expect(scheduler.repo.get(row.id)).toMatchObject({ status: 'done', pendingJobId: null });
    }
  );
  test('a deleted source completes the schedule without another job', async () => {
    const row = create();
    gone = true;
    expect(await fire(row.id)).toMatchObject({
      status: 'done',
      pendingJobId: null,
      nextRunAt: null,
      lastOutcome: 'source_gone',
    });
    expect(deliveries).toEqual([]);
  });
  test('a source that is not due yet skips the check and keeps the normal cadence', async () => {
    let due = false;
    scheduler.registerSource({
      kind: 'waiting',
      facts: async () => (due ? { summary: 'Review now' } : 'not_due'),
    });
    const row = create('waiting');
    for (let check = 0; check < 3; check++) {
      const skipped = await fire(row.id);
      expect(skipped).toMatchObject({
        status: 'active',
        lastOutcome: 'skipped_not_due',
        nextRunAt: now + 60000,
      });
      expect(skipped.pendingJobId).not.toBeNull();
    }
    expect(deliveries).toEqual([]);
    due = true;
    expect(await fire(row.id)).toMatchObject({ status: 'active', lastOutcome: 'fired' });
    expect(deliveries.map((delivery) => delivery.text)).toEqual(['Review now']);
  });
  test('pause while facts are loading prevents delivery and cannot resurrect the schedule', async () => {
    const row = create();
    scheduler.registerSource({
      kind: 'goal',
      facts: async () => {
        new SessionScheduleRunWriter(db).pause(scheduler.repo.get(row.id)!);
        return { summary: 'Changed' };
      },
    });
    expect(await fire(row.id)).toMatchObject({ status: 'paused', pendingJobId: null });
    expect(deliveries).toEqual([]);
  });
  test('retrying a failed delivery keeps the same idempotency key', async () => {
    const row = create();
    const job = jobs.getJob(row.pendingJobId!)!;
    now = row.nextRunAt!;
    const handler = createSessionScheduleFire({
      ...deps(),
      deliver: async () => {
        throw new Error('offline');
      },
    });
    await expect(handler(job)).rejects.toThrow('offline');
    now += 1000;
    await expect(handler(job)).rejects.toThrow('offline');
    await createSessionScheduleFire(deps())(job);
    expect(deliveries[0].id).toBe(`schedule:${row.id}:${row.nextRunAt}`);
    await createSessionScheduleFire(deps())(job);
    expect(deliveries).toHaveLength(1);
  });
  test('a run starts and ends without touching its state on the main connection', async () => {
    const row = create();
    const onMain = (['countDue', 'recordRun', 'recordOutcome', 'setPending', 'list'] as const).map(
      (method) => spyOn(scheduler.repo, method)
    );
    const fired = await fire(row.id);
    status = 'running';
    const busy = await fire(row.id);
    const calls = onMain.map((method) => method.mock.calls.length);

    expect([fired, busy].map(({ lastOutcome }) => lastOutcome)).toEqual(['fired', 'skipped_busy']);
    expect(jobs.getJob(busy.pendingJobId!)?.status).toBe('pending');
    expect(calls).toEqual([0, 0, 0, 0, 0]);
  });
  test('a run that ends after its schedule was paused changes nothing', async () => {
    const stale = create();
    new SessionScheduleRunWriter(db).pause(stale);
    const paused = scheduler.repo.get(stale.id);
    expect(await scheduler.finishRun(stale, 'fired', 'm', now)).toBe(false);
    expect(scheduler.repo.get(stale.id)).toEqual(paused);
  });
});
