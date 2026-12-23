import type { SDKMessage } from '@hyperneo/shared/sdk';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { SESSION_SCHEDULE_FIRE } from '../../../../src/lib/job-queue-constants';
import { neoDerivedId } from '../../../../src/lib/neo/derived-id';
import {
  missedReminderSlots,
  nextScheduleRun,
  scheduleRunPeriod,
} from '../../../../src/lib/scheduler/session-schedule-cadence';
import { createSessionScheduleFire } from '../../../../src/lib/scheduler/session-schedule-fire';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { reserveNeoConversation } from '../../../../src/storage/repositories/neo-conversation-reservation';
import { NeoPublicationRepository } from '../../../../src/storage/repositories/neo-publication-repository';
import {
  type ScheduledTaskClaim,
  SessionRepository,
} from '../../../../src/storage/repositories/session-repository';
import {
  ScheduledTaskDispatchRefused,
  sessionScheduleRunWrites,
} from '../../../../src/storage/repositories/session-schedule-run-write';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository';
import { Database } from '../../../../src/storage/sqlite-compat';
import { makeSessionOfKind } from '../../helpers/session-kinds';

describe('sessionScheduleRunWrites direct reminder', () => {
  let db: Database;
  let jobs: JobQueueRepository;
  let scheduler: SessionScheduler;
  const conversation = 'defe55ed-c3d8-4771-a496-d0de1275f51d';
  const owner = 'neo:' + conversation;
  const now = Date.now();
  const at = now - 10000;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    reserveNeoConversation(db, conversation, now);
    jobs = new JobQueueRepository(db);
    scheduler = new SessionScheduler(db, jobs);
  });
  afterEach(() => db.close());

  const create = (
    sourceKind = 'direct_reminder',
    target = owner,
    repeat = false,
    policy = 'errors'
  ) => {
    const schedule = scheduler.create(
      {
        sourceKind,
        sourceId:
          sourceKind === 'scheduled_task' ? JSON.stringify([owner, 'call', policy]) : 'call',
        target: { adapter: 'hyperneo', id: target },
        note: 'Call the venue',
        cadence: repeat ? { kind: 'every', everyMs: 60000 } : { kind: 'once', at },
        nudgeEvery: 1,
        createdBySession: owner,
      },
      at - 60000
    );
    const [job] = jobs.dequeue(SESSION_SCHEDULE_FIRE);
    expect(schedule.pendingJobId).toBe(job.id);
    const post = (token = job.claimToken) =>
      gatewayFor(db).call(sessionScheduleRunWrites, 'notify', schedule.id, job.id, token, now);
    return { post, schedule, job };
  };
  const publications = () => db.prepare('SELECT publication_id FROM neo_publications').all();

  const open = async (id: string, title: string, _owner: string, claim: ScheduledTaskClaim) => {
    const result = await gatewayFor(db).call(
      sessionScheduleRunWrites,
      'dispatchTask',
      claim,
      id,
      now,
      { session: makeSessionOfKind('non_space', { id, title }), options: {} }
    );
    if (result.outcome === 'superseded' || result.outcome === 'target_gone')
      throw new ScheduledTaskDispatchRefused(result.outcome);
    expect(result.outcome).toBe('fired');
  };

  test.each(['always', 'errors', 'silent'])(
    'dispatches once and reports a failure once under %s',
    async (policy) => {
      const { job, schedule } = create('scheduled_task', owner, false, policy);
      const sessions: string[] = [];
      const fire = createSessionScheduleFire({
        scheduler,
        openTask: async (id, title, ownerSessionId, claim) => {
          expect(title).toBe('Call the venue');
          expect(ownerSessionId).toBe(owner);
          await open(id, title, ownerSessionId, claim);
          sessions.push(id);
        },
        status: async () => 'running',
        deliver: async () => {
          throw new Error('Unexpected owner wake');
        },
      });
      expect(await fire(job)).toEqual({ outcome: 'fired' });
      expect(await fire(job)).toEqual({ outcome: 'superseded' });
      expect(sessions).toHaveLength(1);
      expect(new SessionRepository(db).getSession(sessions[0])?.title).toBe('Call the venue');
      expect(jobs.listJobs({ queue: 'mailbox' })).toMatchObject([
        {
          payload: {
            to: { sessionId: sessions[0] },
            message: { inputKind: 'task', message: { content: schedule.note } },
          },
        },
      ]);
      const unfinished = () => gatewayFor(db).call(sessionScheduleRunWrites, 'unsettledTasks');
      const report = (failed = true) =>
        gatewayFor(db).call(sessionScheduleRunWrites, 'reportTask', sessions[0], failed);
      await report(false);
      expect(await unfinished()).toEqual(sessions);
      await report();
      await report();
      expect(await unfinished()).toEqual([]);
      expect(publications()).toHaveLength(policy === 'silent' ? 0 : 1);
      expect(scheduler.repo.listRuns(schedule.id, 2)).toMatchObject([{ outcome: 'failed' }]);
    }
  );

  test('waits for the fallback result after an intercepted billing error', async () => {
    const { job, schedule } = create('scheduled_task', owner, false, 'always');
    const fire = createSessionScheduleFire({
      scheduler,
      openTask: open,
      status: async () => 'running',
      deliver: async () => {},
    });
    expect(await fire(job)).toEqual({ outcome: 'fired' });
    const sessionId = `scheduled:${schedule.id}:${schedule.nextRunAt}`;
    const messages = new SDKMessageRepository(db);
    const record = (uuid: string, result: string, isError: boolean) =>
      messages.saveSDKMessage(sessionId, {
        type: 'result',
        subtype: 'success',
        is_error: isError,
        result,
        uuid,
        session_id: sessionId,
      } as SDKMessage);
    const report = () =>
      gatewayFor(db).call(sessionScheduleRunWrites, 'reportTask', sessionId, false);
    expect(record('billing', 'Billing limit reached', true)).toBe(true);
    messages.markResultRecoveryIntercepted(sessionId, 'billing', true);
    await report();
    expect(scheduler.repo.listRuns(schedule.id, 1)).toMatchObject([{ outcome: 'fired' }]);
    expect(publications()).toHaveLength(0);

    expect(record('fallback', 'Report ready', false)).toBe(true);
    await report();
    expect(scheduler.repo.listRuns(schedule.id, 1)).toMatchObject([{ outcome: 'completed' }]);
    expect(publications()).toHaveLength(1);
  });

  test.each([false, true])(
    'only settles a failed start on the final attempt (repeat=%s)',
    async (repeat) => {
      const { job, schedule } = create('scheduled_task', owner, repeat);
      const fire = createSessionScheduleFire({
        scheduler,
        openTask: async () => {
          throw new Error('Unavailable');
        },
        status: async () => 'running',
        deliver: async () => {},
      });
      await expect(fire(job)).rejects.toThrow('Unavailable');
      expect(publications()).toHaveLength(0);
      expect(await fire({ ...job, retryCount: job.maxRetries })).toEqual({ outcome: 'failed' });
      expect(publications()).toHaveLength(1);
      expect(scheduler.repo.listRuns(schedule.id, 2)).toMatchObject([{ outcome: 'failed' }]);
      const next = scheduler.repo.get(schedule.id);
      expect(next?.status).toBe(repeat ? 'active' : 'done');
      expect(next?.pendingJobId).not.toBe(job.id);
    }
  );

  test.each(['target_gone', 'superseded'] as const)(
    'an abandoned handoff (%s) leaves no session or mailbox message',
    async (outcome) => {
      const { job } = create('scheduled_task');
      let sessionId = '';
      const fire = createSessionScheduleFire({
        scheduler,
        openTask: async (id, title, ownerSessionId, claim) => {
          sessionId = id;
          if (outcome === 'target_gone') db.exec('DELETE FROM neo_conversation');
          else jobs.requeue(job.id, at, job.claimToken);
          await open(id, title, ownerSessionId, claim);
        },
        status: async () => 'running',
        deliver: async () => {
          throw new Error('Unexpected owner wake');
        },
      });
      expect(await fire(job)).toEqual({ outcome });
      expect(new SessionRepository(db).getSession(sessionId)).toBeNull();
      expect(jobs.listJobs({ queue: 'mailbox' })).toHaveLength(0);
    }
  );

  test.each([
    [
      '0,30 1 * * *',
      '2025-10-30T05:30Z',
      '2025-11-02T06:05Z',
      '2025-11-02T05:30Z',
      '2025-11-03T06:00Z',
      6,
    ],
    [
      '15,45 2 * * *',
      '2025-03-06T07:15Z',
      '2025-03-09T07:15Z',
      '2025-03-09T07:00Z',
      '2025-03-10T06:15Z',
      6,
    ],
    [
      '0 9 * * 1-5',
      '2025-09-05T13:00Z',
      '2025-09-09T12:59Z',
      '2025-09-08T13:00Z',
      '2025-09-09T13:00Z',
      1,
    ],
    [
      '0 9 * * *',
      '2025-09-05T13:00Z',
      '2025-09-09T13:00Z',
      '2025-09-09T13:00Z',
      '2025-09-10T13:00Z',
      4,
    ],
  ])('recovers the last slot of %s after %s', async (cron, due, fired, period, next, count) => {
    const cadence = { kind: 'cron', timezone: 'America/New_York', cron } as const;
    const schedule = await scheduler.createAsync(
      {
        sourceKind: 'direct_reminder',
        sourceId: 'morning',
        createdBySession: owner,
        note: 'Call',
        target: { adapter: 'hyperneo', id: owner },
        cadence,
        nudgeEvery: 1,
      },
      Date.parse(due) - 60000
    );
    const [job] = jobs.dequeue(SESSION_SCHEDULE_FIRE);
    expect(schedule.pendingJobId).toBe(job.id);
    const now = Date.parse(fired);
    const slot = Date.parse(period);
    const post = () =>
      gatewayFor(db).call(
        sessionScheduleRunWrites,
        'notify',
        schedule.id,
        job.id,
        job.claimToken,
        now
      );
    expect(await post()).toMatchObject({ outcome: 'fired', created: true });
    expect(await post()).toEqual({ outcome: 'superseded' });
    const id = neoDerivedId(JSON.stringify(['direct_reminder', conversation, schedule.id, slot]));
    expect(publications()).toEqual([{ publication_id: id }]);
    expect(scheduler.repo.listRuns(schedule.id, 5)).toEqual([
      expect.objectContaining({
        missed: { count, atLeast: false },
        periodAt: slot,
        dueAt: Date.parse(due),
        firedAt: now,
        messageId: id,
      }),
    ]);
    expect(scheduler.repo.get(schedule.id)?.nextRunAt).toBe(Date.parse(next));
    expect(scheduleRunPeriod({ ...schedule, sourceKind: 'reminder' }, now)).toBeNull();
  });

  test.each([
    ['0,30 1 * * *', '2024-11-03T05:30Z', '2024-11-04T06:00Z'],
    ['*/15 1 * * *', '2024-11-03T05:45Z', '2024-11-04T06:00Z'],
    ['* * * * *', '2024-11-03T05:59Z', '2024-11-03T07:00Z'],
    ['30 0-5 * * *', '2024-11-03T06:20Z', '2024-11-03T07:30Z'],
    ['15,45 2 * * *', '2024-03-10T06:59Z', '2024-03-10T07:00Z'],
    ['15,45 2 * * *', '2024-03-10T07:00Z', '2024-03-11T06:15Z'],
    ['0 9 * * 1-5', '2024-11-01T13:00Z', '2024-11-04T14:00Z'],
  ])('uses local clock occurrences for %s after %s', (cron, start, result) => {
    const cadence = { kind: 'cron', cron, timezone: 'America/New_York' } as const;
    expect(nextScheduleRun(cadence, Date.parse(start), 'direct_reminder')).toBe(Date.parse(result));
  });

  test('fixed intervals and legacy checks still advance through a repeated hour', () => {
    const start = Date.parse('2024-11-03T05:30Z');
    const legacy = { kind: 'cron', cron: '0,30 1 * * *', timezone: 'America/New_York' } as const;
    expect(nextScheduleRun(legacy, start, 'reminder')).toBe(Date.parse('2024-11-03T06:00Z'));
    expect(nextScheduleRun({ kind: 'every', everyMs: 3600000 }, start, 'direct_reminder')).toBe(
      start + 3600000
    );
  });

  test('dispatch and resume both skip the second copy of a calendar reminder', async () => {
    const start = Date.parse('2024-11-03T05:00Z');
    const schedule = await scheduler.createAsync(
      {
        sourceKind: 'direct_reminder',
        sourceId: 'calendar',
        note: 'Call',
        target: { adapter: 'hyperneo', id: owner },
        cadence: { kind: 'cron', cron: '0,30 1 * * *', timezone: 'America/New_York' },
        nudgeEvery: 1,
        createdBySession: owner,
      },
      start
    );
    const [job] = jobs.dequeue(SESSION_SCHEDULE_FIRE);
    expect(schedule.nextRunAt).toBe(start + 1800000);
    expect(
      await gatewayFor(db).call(
        sessionScheduleRunWrites,
        'notify',
        schedule.id,
        job.id,
        job.claimToken,
        start + 1800000
      )
    ).toMatchObject({ outcome: 'fired' });
    const updated = scheduler.repo.get(schedule.id)!;
    const tomorrow = Date.parse('2024-11-04T06:00Z');
    expect(updated.nextRunAt).toBe(tomorrow);
    expect(scheduler.resume(scheduler.pause(updated)!, start + 2100000)?.nextRunAt).toBe(tomorrow);
  });

  test('createSessionScheduleFire posts without waking a worker and signals only after commit', async () => {
    const { schedule, job } = create();
    const seen: [string, number, number][] = [];
    const fire = createSessionScheduleFire({
      scheduler,
      status: async () => {
        throw new Error('unexpected worker lookup');
      },
      deliver: async () => {
        throw new Error('unexpected worker delivery');
      },
      notified: (id) => {
        seen.push([id, publications().length, scheduler.repo.listRuns(schedule.id, 5).length]);
      },
    });
    expect(await fire(job)).toEqual({ outcome: 'fired' });
    expect(await fire(job)).toEqual({ outcome: 'superseded' });
    expect(seen).toEqual([[conversation, 1, 1]]);
  });

  test('createSessionScheduleFire reconciles an existing notification without another event', async () => {
    const { schedule, job } = create();
    const publicationId = neoDerivedId(
      JSON.stringify(['direct_reminder', conversation, schedule.id, at])
    );
    const receipt = new NeoPublicationRepository(db).append({
      conversationId: conversation,
      publicationId,
      verbatim: true,
      fullText: schedule.note,
      links: [],
    });
    expect(receipt).toMatchObject({ accepted: true, created: true });
    const seen: string[] = [];
    const fire = createSessionScheduleFire({
      scheduler,
      status: async () => 'running',
      deliver: async () => {
        throw new Error('unexpected worker delivery');
      },
      notified: (id) => seen.push(id),
    });
    expect(await fire(job)).toEqual({ outcome: 'fired' });
    expect(seen).toEqual([]);
    expect(publications()).toHaveLength(1);
    expect(scheduler.repo.listRuns(schedule.id, 5)[0]?.messageId).toBe(publicationId);
  });

  test('recover preserves the due period even when the replacement job runs later', async () => {
    const { schedule, job } = create('direct_reminder', owner, true);
    jobs.deleteJob(job.id);
    expect(scheduler.recover(now)).toBe(1);
    expect(scheduler.repo.get(schedule.id)?.nextRunAt).toBe(at);
    const [replacement] = jobs.dequeue(SESSION_SCHEDULE_FIRE);
    expect(replacement.runAt).toBe(now);
    const fire = createSessionScheduleFire({
      scheduler,
      status: async () => 'running',
      deliver: async () => {
        throw new Error('unexpected worker delivery');
      },
    });
    expect(await fire(replacement)).toEqual({ outcome: 'fired' });
    expect(scheduler.repo.listRuns(schedule.id, 5)[0]?.dueAt).toBe(at);
    expect(scheduler.repo.get(schedule.id)?.nextRunAt).toBe(at + 60000);
  });

  test('one claimed slot leaves exactly one durable notification and one linked receipt', async () => {
    const { post, schedule } = create();
    expect(await post('stale')).toEqual({ outcome: 'superseded' });
    expect(publications()).toHaveLength(0);
    const results = await Promise.all([post(), post()]);
    expect(results.map((result) => result.outcome).sort()).toEqual(['fired', 'superseded']);
    const [receipt] = scheduler.repo.listRuns(schedule.id, 5);
    expect(receipt).toMatchObject({ periodAt: at, dueAt: at, outcome: 'fired' });
    expect(publications()).toHaveLength(1);
    expect(new NeoPublicationRepository(db).get(conversation, receipt.messageId!)).toMatchObject({
      fullText: 'Call the venue',
      verbatim: true,
    });
    expect(scheduler.repo.get(schedule.id)?.status).toBe('done');
    expect(jobs.listJobs({ queue: 'mailbox' })).toHaveLength(0);
  });

  test('only the current claim can post after the job is returned to the queue', async () => {
    const { post, job } = create();
    jobs.requeue(job.id, at, job.claimToken);
    expect(await post(null)).toEqual({ outcome: 'superseded' });
    const [replacement] = jobs.dequeue(SESSION_SCHEDULE_FIRE);
    expect(await post()).toEqual({ outcome: 'superseded' });
    expect(publications()).toHaveLength(0);
    expect(await post(replacement.claimToken)).toMatchObject({ outcome: 'fired' });
    expect(publications()).toHaveLength(1);
  });

  test('failed history write rolls back publication and permits a clean retry', async () => {
    const { post, schedule } = create();
    db.exec(
      "CREATE TRIGGER fail_run BEFORE INSERT ON session_schedule_runs BEGIN SELECT RAISE(ABORT, 'history failed'); END"
    );
    await expect(post()).rejects.toThrow('history failed');
    expect(publications()).toHaveLength(0);
    expect(scheduler.repo.get(schedule.id)?.pendingJobId).toBe(schedule.pendingJobId);
    db.exec('DROP TRIGGER fail_run');
    expect(await post()).toMatchObject({ outcome: 'fired' });
    expect(publications()).toHaveLength(1);
  });

  test('missedReminderSlots bounds calendar work and leaves one-offs and legacy runs alone', () => {
    const schedule = {
      cadence: { kind: 'cron', cron: '* * * * *', timezone: 'UTC' },
      sourceKind: 'direct_reminder',
      nextRunAt: 60000,
    } as const;
    expect(missedReminderSlots(schedule, 60000)).toBeNull();
    expect(missedReminderSlots(schedule, 60000 * 101)).toEqual({ count: 100, atLeast: false });
    expect(missedReminderSlots(schedule, 60000 * 10000)).toEqual({ count: 100, atLeast: true });
    expect(missedReminderSlots({ ...schedule, sourceKind: 'reminder' }, 120000)).toBeNull();
    expect(
      missedReminderSlots({ ...schedule, cadence: { kind: 'once', at: 60000 } }, 120000)
    ).toBeNull();
  });

  test('a failed interval commit leaves no publication when retry crosses slots', async () => {
    const { schedule, job, post } = create('direct_reminder', owner, true);
    db.exec(
      "CREATE TRIGGER fail_next BEFORE UPDATE OF next_run_at ON session_schedules BEGIN SELECT RAISE(ABORT, 'advance failed'); END"
    );
    await expect(post()).rejects.toThrow('advance failed');
    expect(publications()).toHaveLength(0);
    expect(scheduler.repo.listRuns(schedule.id, 5)).toHaveLength(0);
    db.exec('DROP TRIGGER fail_next');
    const slot = at + 300000;
    const retry = () =>
      gatewayFor(db).call(
        sessionScheduleRunWrites,
        'notify',
        schedule.id,
        job.id,
        job.claimToken,
        slot + 10000
      );
    expect(await retry()).toMatchObject({ outcome: 'fired', created: true });
    expect(await retry()).toEqual({ outcome: 'superseded' });
    const id = neoDerivedId(JSON.stringify(['direct_reminder', conversation, schedule.id, slot]));
    expect(publications()).toEqual([{ publication_id: id }]);
    expect(scheduler.repo.listRuns(schedule.id, 5)).toEqual([
      expect.objectContaining({
        periodAt: slot,
        dueAt: at,
        messageId: id,
        missed: { count: 5, atLeast: false },
      }),
    ]);
  });

  test('the previous owner cannot receive notifications after a conversation reset', async () => {
    const { post } = create();
    db.exec('DELETE FROM neo_conversation');
    expect(await post()).toEqual({ outcome: 'target_gone' });
    expect(publications()).toHaveLength(0);
  });

  test('a different target cannot receive the reminder', async () => {
    const { post } = create('direct_reminder', 'neo:other');
    expect(await post()).toEqual({ outcome: 'target_gone' });
    expect(publications()).toHaveLength(0);
  });

  test('legacy reminders never turn into notifications', async () => {
    const { post, schedule } = create('reminder');
    expect(await post()).toEqual({ outcome: 'superseded' });
    expect(scheduler.repo.listRuns(schedule.id, 5)).toHaveLength(0);
    expect(publications()).toHaveLength(0);
  });

  test.each([0, 59999, 60000, 197000])(
    'one direct reminder covers the latest slot after %i ms',
    async (delay) => {
      const { job, schedule } = create('direct_reminder', owner, true);
      const slot = at + Math.floor(delay / 60000) * 60000;
      const id = neoDerivedId(JSON.stringify(['direct_reminder', conversation, schedule.id, slot]));
      const post = () =>
        gatewayFor(db).call(
          sessionScheduleRunWrites,
          'notify',
          schedule.id,
          job.id,
          job.claimToken,
          at + delay
        );
      expect(await post()).toMatchObject({ outcome: 'fired' });
      expect(await post()).toEqual({ outcome: 'superseded' });
      expect(publications()).toHaveLength(1);
      expect(scheduler.repo.listRuns(schedule.id, 5)).toEqual([
        expect.objectContaining({ periodAt: slot, dueAt: at, firedAt: at + delay, messageId: id }),
      ]);
      expect(scheduler.repo.get(schedule.id)?.nextRunAt).toBe(slot + 60000);
    }
  );

  test('a recurring reminder advances without waiting for a model', async () => {
    const { post, schedule } = create('direct_reminder', owner, true);
    expect(await post()).toEqual({ outcome: 'fired', conversationId: conversation, created: true });
    const next = scheduler.repo.get(schedule.id)!;
    expect(next.status).toBe('active');
    expect(next.pendingJobId).not.toBe(schedule.pendingJobId);
    expect(next.nextRunAt).toBe(at + 60000);
  });
});
