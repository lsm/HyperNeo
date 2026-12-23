import type { SDKMessage } from '@hyperneo/shared/sdk';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner';
import { SessionRepository } from '../../../../src/storage/repositories/session-repository';
import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository';
import { makeSessionOfKind } from '../../helpers/session-kinds';
import { recordedWorkInvoke } from '../../helpers/recorded-work-invoke';
import { createCoreTodoPack } from '../../../../src/lib/neo/core-todo-checks';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract';
import { createNeoTodoOperations } from '../../../../src/lib/neo/todo-operations';
import { createOperationRegistry } from '../../../../src/lib/operations/registry';
import { scheduledMatterId, scheduledTodoId } from '../../../../src/lib/scheduler/scheduled-task';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository';
import { existingTodoTarget } from '../../helpers/todo-check-packs';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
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
import { sessionScheduleRunWrites } from '../../../../src/storage/repositories/session-schedule-run-write';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';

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

  function scheduledFire(
    rankStart: NonNullable<NeoPack['rankStart']> = async () => ({
      provider: 'anthropic',
      model: 'sonnet',
      effort: 'low',
      rankingId: 'ranked',
    })
  ) {
    let advances = 0;
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    const packs = [
      createCoreTodoPack(db, async () => null),
      { id: 'routing', describe: 'Model routing', instructions: () => '', rankStart },
    ];
    const registry = createOperationRegistry(
      createNeoTodoOperations(
        store,
        sessions,
        {
          enabledPacks: () => packs,
          resolveTarget: existingTodoTarget,
          advance: async () => {
            advances++;
          },
          recompute: async (todo) => todo,
          proceed: async () => ({ ok: false, reason: 'unexpected proceed' }),
          retry: async () => ({ ok: false, reason: 'unexpected retry' }),
          stop: async () => null,
          readWorkerStatus: async () => null,
        },
        () => packs,
        () => null
      )
    );
    return {
      store,
      sessions,
      packs,
      advances: () => advances,
      fire: createSessionScheduleFire({
        scheduler,
        operations: () => registry,
        workspaceRoot: '/test',
        status: async () => 'running',
        deliver: async () => {
          throw new Error('Unexpected owner wake');
        },
      }),
    };
  }

  test('uses normal Todo routing once per occurrence under the same Matter', async () => {
    const { job, schedule } = create('scheduled_task', owner, true);
    const { fire, store, sessions, advances } = scheduledFire();
    const matterId = scheduledMatterId(schedule.id);
    expect(await fire(job)).toEqual({ outcome: 'fired' });
    expect(await fire(job)).toEqual({ outcome: 'superseded' });
    expect(advances()).toBe(1);
    expect(store.getMatter(matterId)).toMatchObject({ sessionId: owner, title: schedule.note! });
    const first = scheduledTodoId(schedule.id, at);
    expect(store.listTodos(matterId)).toMatchObject([{ id: first, instruction: schedule.note! }]);
    expect(sessions.get(first)).toMatchObject({
      verb: 'start',
      provider: 'anthropic',
      model: 'sonnet',
      effort: 'low',
    });
    store.updateTodo(store.getTodo(first)!, { state: 'done', finishedAt: now }, now);
    store.settleMatter(store.getMatter(matterId)!, 'done', 'First run finished', now);
    expect(store.getMatter(matterId)?.status).toBe('done');
    const next = scheduler.repo.get(schedule.id)?.nextRunAt;
    expect(next).toBe(at + 60000);
    const time = spyOn(Date, 'now').mockReturnValue(next!);
    try {
      const [second] = jobs.dequeue(SESSION_SCHEDULE_FIRE);
      expect(await fire(second)).toEqual({ outcome: 'fired' });
    } finally {
      time.mockRestore();
    }
    expect(advances()).toBe(2);
    expect(store.getMatter(matterId)?.status).toBe('open');
    expect(
      store
        .listTodos(matterId)
        .map(({ id }) => id)
        .sort()
    ).toEqual([first, scheduledTodoId(schedule.id, next!)].sort());
    expect(scheduler.repo.listRuns(schedule.id, 2)).toMatchObject([
      { outcome: 'fired', messageId: scheduledTodoId(schedule.id, next!) },
      { outcome: 'fired', messageId: first },
    ]);
    expect(publications()).toHaveLength(0);
    expect(jobs.listJobs({ queue: 'mailbox' })).toHaveLength(0);
  });

  test('reranks the same blocked Todo on retry when a route becomes available', async () => {
    const { job, schedule } = create('scheduled_task');
    let available = false;
    const { fire, store, sessions, packs, advances } = scheduledFire(async () =>
      available
        ? {
            provider: 'anthropic',
            model: 'sonnet',
            effort: 'low',
            rankingId: 'ranked',
          }
        : { reason: 'No provider available' }
    );
    expect(await fire(job)).toEqual({ outcome: 'fired' });
    const id = scheduledTodoId(schedule.id, at);
    expect(store.getTodo(id)).toMatchObject({
      state: 'blocked',
      blockedBy: 'failure',
      blockedReason: 'No provider available',
    });
    expect(advances()).toBe(0);
    const started: unknown[] = [];
    const gateway = gatewayFor(db);
    const runner = createNeoTodoRunner({
      limits: () => ({ running: 0, perGroup: 0 }),
      write: gateway.run.bind(gateway),
      store,
      sessions,
      packs: () => packs,
      tell: async () => {},
      attend: async () => {},
      changed: () => {},
      invoke: recordedWorkInvoke(sessions.inputs, async (_caller, name, input) => {
        if (name === 'work.start') started.push(input);
        return {
          kind: 'completed',
          value: {
            ok: true,
            value: { ref: { adapter: 'hyperneo', id: 'worker' } },
          },
        };
      }),
    });
    await runner.retry(id);
    expect(store.getTodo(id)?.state).toBe('blocked');
    expect(started).toEqual([]);
    available = true;
    expect(await runner.retry(id)).toMatchObject({
      ok: true,
      todo: { id, state: 'doing' },
    });
    expect(started).toMatchObject([{ model: 'sonnet', provider: 'anthropic', effort: 'low' }]);
    expect(store.listTodos(scheduledMatterId(schedule.id))).toHaveLength(1);
  });

  test('settles an in-flight legacy session once and excludes ordinary Todos from recovery', async () => {
    const { job, schedule } = create('scheduled_task', owner, true);
    const sessionId = `scheduled:${schedule.id}:${at}`;
    const gateway = gatewayFor(db);
    new SessionRepository(db).createSession(makeSessionOfKind('non_space', { id: sessionId }));
    await scheduler.startRun(job);
    await gateway.call(sessionScheduleRunWrites, 'finish', {
      schedule,
      outcome: 'fired',
      digest: null,
      messageId: sessionId,
      now,
    });
    const pending = () => gateway.call(sessionScheduleRunWrites, 'unsettledLegacyTasks');
    const settle = () =>
      gateway.call(sessionScheduleRunWrites, 'reportLegacyTask', sessionId, true);
    expect(await pending()).toEqual([sessionId]);
    expect(await settle()).toBe(conversation);
    await settle();
    expect(publications()).toHaveLength(1);
    expect(scheduler.repo.listRuns(schedule.id, 1)).toMatchObject([{ outcome: 'failed' }]);
    const next = scheduler.repo.get(schedule.id)!.nextRunAt!;
    const time = spyOn(Date, 'now').mockReturnValue(next);
    try {
      const [second] = jobs.dequeue(SESSION_SCHEDULE_FIRE);
      expect(await scheduledFire().fire(second)).toEqual({ outcome: 'fired' });
    } finally {
      time.mockRestore();
    }
    expect(await pending()).toEqual([]);
  });

  test('recovers a completed legacy session from its persisted result', async () => {
    const { job, schedule } = create('scheduled_task', owner, false, 'always');
    const sessionId = `scheduled:${schedule.id}:${at}`;
    const gateway = gatewayFor(db);
    new SessionRepository(db).createSession(makeSessionOfKind('non_space', { id: sessionId }));
    await scheduler.startRun(job);
    await gateway.call(sessionScheduleRunWrites, 'finish', {
      schedule,
      outcome: 'fired',
      digest: null,
      messageId: sessionId,
      now,
    });
    const report = () =>
      gateway.call(sessionScheduleRunWrites, 'reportLegacyTask', sessionId, false);
    await report();
    expect(publications()).toHaveLength(0);
    const messages = new SDKMessageRepository(db);
    expect(
      messages.saveSDKMessage(sessionId, {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Report ready',
        uuid: neoDerivedId('legacy-result'),
        session_id: sessionId,
      } as SDKMessage)
    ).toBe(true);
    expect(await report()).toBe(conversation);
    expect(scheduler.repo.listRuns(schedule.id, 1)).toMatchObject([{ outcome: 'completed' }]);
    expect(publications()).toHaveLength(1);
  });

  test.each(['target_gone', 'superseded'] as const)(
    'does not add a Todo if %s while routing',
    async (outcome) => {
      const { job, schedule } = create('scheduled_task');
      const { fire, store } = scheduledFire(async () => {
        if (outcome === 'target_gone') db.exec('DELETE FROM neo_conversation');
        else jobs.requeue(job.id, at, job.claimToken);
        return { provider: 'anthropic', model: 'sonnet', effort: 'low', rankingId: 'ranked' };
      });
      expect(await fire(job)).toEqual({ outcome });
      expect(store.listTodos(scheduledMatterId(schedule.id))).toHaveLength(0);
      expect(publications()).toHaveLength(0);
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
