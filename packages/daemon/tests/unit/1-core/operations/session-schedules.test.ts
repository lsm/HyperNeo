import { scheduleAdapters } from '../../helpers/schedule-adapters';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createSessionScheduleOperations } from '../../../../src/lib/scheduler/operations';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules';
import { SESSION_SCHEDULE_FIRE } from '../../../../src/lib/job-queue-constants';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry';
import { reserveNeoConversation } from '../../../../src/storage/repositories/neo-conversation-reservation';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway';
import {
  SessionScheduleRunWriter,
  sessionScheduleRunWrites,
} from '../../../../src/storage/repositories/session-schedule-run-write';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';

const neo: OperationCaller = { source: 'mcp', sessionId: 'neo:root', role: 'neo' };
const human: OperationCaller = { source: 'rpc', principal: 'local' };
const worker: OperationCaller = { source: 'mcp', sessionId: 'worker-1' };
const target = { adapter: 'hyperneo', id: 'worker-1' };
const hourly = { kind: 'every', everyMs: 3_600_000 } as const;

describe('session schedules', () => {
  let db: Database;
  let jobs: JobQueueRepository;
  let scheduler: SessionScheduler;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    jobs = new JobQueueRepository(db);
    scheduler = new SessionScheduler(db, jobs);
  });
  afterEach(() => db.close());

  const call = async (name: string, input: unknown, caller = neo) => {
    const outcome = await invokeOperation(
      createOperationRegistry(createSessionScheduleOperations(scheduler, scheduleAdapters)),
      name,
      input,
      caller
    );
    return outcome.kind === 'completed' ? outcome.value : outcome;
  };
  const pending = () =>
    jobs.listJobs({ queue: SESSION_SCHEDULE_FIRE, status: ['pending'] }).map((job) => ({
      scheduleId: (job.payload as { scheduleId: string }).scheduleId,
      runAt: job.runAt,
    }));

  const createReminder = 'schedule.reminder.create';
  const once = (ms = 60000) => ({ kind: 'once' as const, at: Date.now() + ms });
  const reminder = (patch: Record<string, unknown> = {}) => ({
    owner: 'neo:root',
    requestId: crypto.randomUUID(),
    note: '  Check the report\rKeep details here  ',
    cadence: once(),
    ...patch,
  });

  test('creating refuses a target nothing can send to, here or on another machine', async () => {
    for (const refused of [
      { adapter: 'neo', id: 'root' },
      { adapter: 'codex-desktop', id: 'thread', daemon: 'other' },
    ])
      expect(
        await call('schedule.session.create', {
          target: refused,
          cadence: hourly,
          note: 'Release check',
        })
      ).toEqual({ ok: false, reason: expect.stringContaining('cannot receive messages') });
    expect(pending()).toEqual([]);
  });

  test('only the local human can create a scheduled Todo, and a retry opens one Matter', async () => {
    reserveNeoConversation(db, 'root', 1);
    const task = reminder({ task: true });
    expect(await call(createReminder, task, neo)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('local_user_required'),
    });
    expect(pending()).toEqual([]);
    expect(await call(createReminder, task, human)).toMatchObject({ ok: true, created: true });
    expect(await call(createReminder, task, human)).toMatchObject({ ok: true, created: false });
    const list = await call(
      'schedule.session.list',
      { scope: 'owner', target: { adapter: 'hyperneo', id: task.owner } },
      human
    );
    expect(list).toMatchObject({
      ok: true,
      schedules: [{ sourceKind: 'scheduled_task', matterId: expect.any(String) }],
    });
    expect(db.prepare('SELECT session_id, request FROM neo_matters').all()).toEqual([
      { session_id: task.owner, request: task.note.trim() },
    ]);
    expect(pending()).toHaveLength(1);
  });

  test('Neo creates one-time reminders, but only the local human creates recurring ones', async () => {
    reserveNeoConversation(db, 'root', 1);
    const single = reminder();
    const results = await Promise.all([
      call(createReminder, single, neo),
      call(createReminder, single, human),
    ]);
    expect(results.map((result) => (result as { created: boolean }).created).sort()).toEqual([
      false,
      true,
    ]);
    const daily = { kind: 'cron', cron: '15 7 * * *', timezone: 'Asia/Shanghai' };
    for (const cadence of [hourly, daily])
      expect(await call(createReminder, reminder({ cadence }), neo)).toMatchObject({
        ok: false,
        reason: expect.stringContaining('local_user_required'),
      });
    expect(pending()).toHaveLength(1);
    const saved = (await call(createReminder, reminder({ cadence: daily }), human)) as {
      schedule: { nextRunAt: number };
    };
    expect(new Date(saved.schedule.nextRunAt).toISOString().slice(11, 16)).toBe('23:15');
    expect(pending()).toHaveLength(2);
  });

  test('creating refuses missing or unrelated owners', async () => {
    expect(await call(createReminder, reminder())).toMatchObject({ ok: false });
    reserveNeoConversation(db, 'root', 1);
    for (const caller of [
      worker,
      { ...neo, sessionId: 'neo:other' },
      { ...neo, cloneSessionId: 'clone' },
    ])
      expect(await call(createReminder, reminder(), caller)).toMatchObject({ ok: false });
    expect(await call(createReminder, reminder({ owner: 'neo:old' }), human)).toEqual({
      ok: false,
      reason: 'owner_changed',
    });
    expect(pending()).toEqual([]);
  });

  test('creating refuses past, too frequent, malformed and out of range times', async () => {
    reserveNeoConversation(db, 'root', 1);
    const timezone = 'America/New_York';
    for (const cadence of [
      once(-1),
      { kind: 'every', everyMs: 1000 },
      { kind: 'every', everyMs: Number.MAX_SAFE_INTEGER },
      { kind: 'cron', cron: '* * * * * *', timezone },
      { kind: 'cron', cron: 'a b c d e', timezone },
      { kind: 'cron', cron: '0 9 * * *' },
      { kind: 'cron', cron: '0 9 * * *', timezone: 'Invalid/Zone' },
    ])
      expect(await call(createReminder, reminder({ cadence }), human)).not.toMatchObject({
        ok: true,
      });
    expect(scheduler.repo.list()).toEqual([]);
    expect(pending()).toEqual([]);
  });

  test('pausing and resuming cannot reopen a settled local day across a time change', async () => {
    const conversation = crypto.randomUUID();
    reserveNeoConversation(db, conversation, 1);
    const owner = 'neo:' + conversation;
    const now = Date.parse('2025-03-08T14:00Z');
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      const row = scheduler.create(
        {
          sourceKind: 'direct_reminder',
          sourceId: 'daily',
          note: 'Earlier',
          target: { adapter: 'hyperneo', id: owner },
          createdBySession: owner,
          cadence: { kind: 'cron', cron: '0 9 * * *', timezone: 'America/New_York' },
        },
        now - 3600000
      );
      const [job] = jobs.dequeue(SESSION_SCHEDULE_FIRE);
      expect(
        await gatewayFor(db).call(
          sessionScheduleRunWrites,
          'notify',
          row.id,
          job.id,
          job.claimToken,
          now
        )
      ).toMatchObject({ created: true });
      const next = Date.parse('2025-03-09T13:00Z');
      expect(pending()).toEqual([{ scheduleId: row.id, runAt: next }]);
      clock.mockReturnValue(now - 1800000);
      const byId = { scheduleId: row.id };
      expect(await call('schedule.session.pause', byId, human)).toMatchObject({ ok: true });
      expect(await call('schedule.session.resume', byId, human)).toMatchObject({ ok: true });
      expect(pending()).toEqual([{ scheduleId: row.id, runAt: next }]);
      expect(scheduler.repo.listRuns(row.id, 5)).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  test('target views distinguish adapters and include reminders from other creators', async () => {
    const external = { adapter: 'codex-desktop', id: target.id };
    const other = { ...neo, sessionId: 'neo:other' };
    for (const [destination, caller, note] of [
      [target, neo, 'Local'],
      [external, neo, 'Delegated'],
      [external, other, 'Second creator'],
    ] as const) {
      await call('schedule.session.create', { target: destination, cadence: hourly, note }, caller);
    }

    expect(await call('schedule.session.list', { target }, human)).toMatchObject({
      ok: true,
      schedules: [{ sourceLabel: 'Local', createdBySession: neo.sessionId }],
    });
    const result = (await call('schedule.session.list', { target: external }, human)) as {
      schedules: unknown[];
    };
    expect(result.schedules).toHaveLength(2);
    expect(result.schedules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceLabel: 'Delegated', createdBySession: neo.sessionId }),
        expect.objectContaining({
          sourceLabel: 'Second creator',
          createdBySession: other.sessionId,
        }),
      ])
    );
  });

  test('Neo schedules an hourly reminder for a session, and one wake is queued for the next hour', async () => {
    const before = Date.now();
    const created = (await call('schedule.session.create', {
      target,
      cadence: hourly,
      note: 'Check the release checklist.',
    })) as { ok: true; schedule: { id: string; status: string; nextRunAt: number } };
    expect(created).toMatchObject({
      ok: true,
      schedule: { status: 'active', note: 'Check the release checklist.', target },
    });
    expect(created.schedule.nextRunAt).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(pending()).toEqual([
      { scheduleId: created.schedule.id, runAt: created.schedule.nextRunAt },
    ]);
    expect(await call('schedule.session.list', { target })).toMatchObject({
      ok: true,
      schedules: [{ id: created.schedule.id }],
    });
    expect(
      await call('schedule.session.list', { target: { adapter: 'hyperneo', id: 'other' } })
    ).toEqual({ ok: true, schedules: [] });
  });

  test('owner scope includes delegated reminders without changing target-only reads', async () => {
    reserveNeoConversation(db, 'root', 1);
    const root = { adapter: 'hyperneo', id: 'neo:root' };
    const input = { scope: 'owner', target: root };
    await call('schedule.session.create', { target, cadence: hourly, note: 'Delegated' });
    await call(
      'schedule.session.create',
      { target: root, cadence: hourly, note: 'Incoming' },
      { ...neo, sessionId: 'neo:other' }
    );
    for (const caller of [human, neo]) {
      expect(await call('schedule.session.list', input, caller)).toMatchObject({
        ok: true,
        scope: 'owner',
        schedules: [{ sourceLabel: 'Delegated', target }],
      });
    }
    expect(await call('schedule.session.list', { target: root }, human)).toMatchObject({
      ok: true,
      schedules: [{ sourceLabel: 'Incoming' }],
    });
  });

  test('owner scope requires a verified local conversation and authorized caller', async () => {
    const root = { adapter: 'hyperneo', id: 'neo:root' };
    const input = { scope: 'owner', target: root };
    const list = (request: unknown, caller = human) =>
      call('schedule.session.list', request, caller);
    expect(await list(input)).toEqual({ ok: false, reason: 'No matching local Neo conversation.' });
    reserveNeoConversation(db, 'root', 1);
    expect(await list({ scope: 'owner' })).toMatchObject({ ok: false });
    for (const destination of [
      { ...root, id: 'neo:other' },
      { ...root, adapter: 'codex-desktop' },
      { ...root, daemon: 'remote' },
    ]) {
      expect(await list({ ...input, target: destination })).toMatchObject({ ok: false });
    }
    expect(await list(input, worker)).toMatchObject({ ok: false });
    expect(await list(input, { ...neo, sessionId: 'neo:other' })).toMatchObject({ ok: false });
    expect(await list(input, { ...neo, sessionId: undefined })).toMatchObject({ ok: false });
    expect(await list(input, { ...neo, cloneSessionId: 'neo:clone:helper' })).toMatchObject({
      ok: false,
    });
    expect(await list(input)).toEqual({ ok: true, scope: 'owner', schedules: [] });
  });

  test('owner reads use the legacy binding only until a conversation is reserved', async () => {
    db.exec("INSERT INTO neo_session_bindings(session_id, kind) VALUES ('neo:root', 'neo')");
    const list = (id: string) =>
      call('schedule.session.list', { scope: 'owner', target: { adapter: 'hyperneo', id } }, human);
    await call('schedule.session.create', { target, cadence: hourly, note: 'Original' });
    await call(
      'schedule.session.create',
      { target, cadence: hourly, note: 'Replacement' },
      { ...neo, sessionId: 'neo:next' }
    );
    expect(await list('neo:root')).toMatchObject({
      ok: true,
      schedules: [{ sourceLabel: 'Original' }],
    });
    expect(await list('neo:next')).toMatchObject({ ok: false });
    reserveNeoConversation(db, 'next', 1);
    expect(await list('neo:root')).toEqual({
      ok: false,
      reason: 'No matching local Neo conversation.',
    });
    expect(await list('neo:next')).toMatchObject({
      ok: true,
      schedules: [{ sourceLabel: 'Replacement' }],
    });
  });

  const endReminder = 'schedule.reminder.end';
  const revision = (row: { id: string; updatedAt: number; pendingJobId: string | null }) => ({
    scheduleId: row.id,
    updatedAt: row.updatedAt,
    pendingJobId: row.pendingJobId,
  });

  test('ending a reminder retains evidence and removes only its queued job', async () => {
    const row = dueReminder();
    scheduler.repo.recordRun(row, 'fired', 'notice', Date.now() - 60000);
    const input = revision(row);
    expect(await call(endReminder, input, human)).toMatchObject({
      ok: true,
      schedule: { status: 'done', pendingJobId: null, nextRunAt: null },
    });
    expect(pending()).toEqual([]);
    expect(scheduler.repo.listRuns(row.id, 5)).toMatchObject([{ messageId: 'notice' }]);
    expect(await call(endReminder, input, human)).toMatchObject({
      ok: false,
      reason: 'changed: refresh the reminder before ending it.',
    });
    expect(await call('schedule.session.resume', { scheduleId: row.id }, human)).toMatchObject({
      ok: false,
    });
  });

  test('ending an owned delegated reminder leaves other schedules intact', async () => {
    reserveNeoConversation(db, 'root', 1);
    const make = (sourceKind: string) =>
      scheduler.create({
        target,
        sourceKind,
        sourceId: sourceKind,
        note: 'Call',
        cadence: { kind: 'every', everyMs: 60000 },
        createdBySession: 'neo:root',
      });
    const goal = make('goal');
    const reminder = make('reminder');
    expect(await call(endReminder, revision(goal), human)).toMatchObject({ ok: false });
    expect(await call(endReminder, revision(reminder), neo)).toMatchObject({ ok: true });
    expect(pending()).toMatchObject([{ scheduleId: goal.id }]);
  });

  test('ending a paused reminder requires its current revision', async () => {
    const row = dueReminder();
    await call('schedule.session.pause', { scheduleId: row.id }, human);
    const paused = scheduler.repo.get(row.id)!;
    expect(paused.status).toBe('paused');
    expect(await call(endReminder, revision(row), human)).toMatchObject({ ok: false });
    expect(
      await call(endReminder, { ...revision(paused), updatedAt: paused.updatedAt - 1 }, human)
    ).toMatchObject({ ok: false });
    expect(await call(endReminder, revision(paused), human)).toMatchObject({
      ok: true,
      schedule: { status: 'done' },
    });
  });

  test('ending cannot steal a claimed job or cross conversations', async () => {
    const row = dueReminder();
    const input = revision(row);
    for (const caller of [worker, { ...neo, sessionId: 'neo:other' }]) {
      expect(await call(endReminder, input, caller)).toMatchObject({ ok: false });
    }
    const [job] = jobs.dequeue(SESSION_SCHEDULE_FIRE);
    expect(await call(endReminder, input, human)).toMatchObject({
      ok: false,
      reason: 'changed: refresh the reminder before ending it.',
    });
    expect(jobs.isClaimCurrent(job.id, job.claimToken)).toBe(true);
    expect(scheduler.repo.get(row.id)?.status).toBe('active');
  });

  test('direct reminder titles are bounded to one line without losing the message', async () => {
    reserveNeoConversation(db, 'root', 1);
    const local = { adapter: 'hyperneo', id: 'neo:root' };
    const title = '📅'.repeat(60);
    const note = title + ' extra\r\nDetails';
    for (const [id, text] of [
      ['long', note],
      ['short', 'Call home\nAfter lunch'],
    ]) {
      scheduler.create({
        target: local,
        sourceKind: 'direct_reminder',
        sourceId: id,
        note: text,
        cadence: { kind: 'every', everyMs: 60000 },
        createdBySession: local.id,
      });
    }
    expect(
      await call('schedule.session.list', { target: local, scope: 'owner' }, human)
    ).toMatchObject({
      ok: true,
      schedules: expect.arrayContaining([
        expect.objectContaining({ sourceLabel: title, note }),
        expect.objectContaining({ sourceLabel: 'Call home', note: 'Call home\nAfter lunch' }),
      ]),
    });
    expect(await call('schedule.session.list', { target: local }, human)).toMatchObject({
      ok: true,
      schedules: [],
    });
  });

  test('labels use reminder text and leave an unavailable source unlabeled', async () => {
    await call('schedule.session.create', { target, cadence: hourly, note: 'Check the release.' });
    scheduler.create({
      target,
      sourceKind: 'removed-pack',
      sourceId: 'old-source',
      note: null,
      cadence: { kind: 'every', everyMs: 3_600_000 },
      createdBySession: null,
    });
    expect(await call('schedule.session.list', { target }, human)).toMatchObject({
      ok: true,
      schedules: expect.arrayContaining([
        expect.objectContaining({ sourceKind: 'reminder', sourceLabel: 'Check the release.' }),
        expect.objectContaining({ sourceKind: 'removed-pack', sourceLabel: null }),
      ]),
    });
  });

  test('a cadence under a minute or a cron with no next run is refused', async () => {
    expect(
      await call('schedule.session.create', {
        target,
        cadence: { kind: 'every', everyMs: 1000 },
        note: 'x',
      })
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/^invalid_cadence/) });
    expect(
      await call('schedule.session.create', {
        target,
        cadence: { kind: 'cron', cron: 'not cron' },
        note: 'x',
      })
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/^invalid_cadence/) });
    expect(pending()).toEqual([]);
  });

  test('only Neo or the local user manages schedules', async () => {
    expect(
      await call('schedule.session.create', { target, cadence: hourly, note: 'x' }, worker)
    ).toEqual({ ok: false, reason: 'This action belongs to Neo or the user.' });
    expect(
      await call('schedule.session.create', { target, cadence: hourly, note: 'x' }, human)
    ).toMatchObject({ ok: true });
  });

  test('reminder controls reject a different conversation before checking status or changing jobs', async () => {
    reserveNeoConversation(db, 'root', 1);
    const { schedule } = (await call('schedule.session.create', {
      target,
      cadence: hourly,
      note: 'Delegated',
    })) as { schedule: { id: string } };
    const input = { scheduleId: schedule.id };
    const missing = { ok: false, reason: 'not_found: no such schedule.' };
    const refused = async () => {
      const before = scheduler.repo.get(schedule.id);
      const jobsBefore = pending();
      const helper = { ...neo, cloneSessionId: 'neo:clone:helper' };
      for (const action of ['pause', 'resume', 'delete']) {
        const name = `schedule.session.${action}`;
        expect(await call(name, input, helper)).toMatchObject({
          kind: 'failed',
          code: 'forbidden',
        });
        expect(await call(name, input, { ...neo, sessionId: 'neo:other' })).toEqual(missing);
        expect(await call(name, input, { ...neo, sessionId: undefined })).toEqual(missing);
      }
      expect(scheduler.repo.get(schedule.id)).toEqual(before);
      expect(pending()).toEqual(jobsBefore);
    };
    await refused();
    expect(await call('schedule.session.pause', input, human)).toMatchObject({ ok: true });
    await refused();
    expect(await call('schedule.session.resume', input, human)).toMatchObject({ ok: true });
    expect(pending()).toHaveLength(1);
  });

  test('even a matching creator cannot change reminders outside the current conversation', async () => {
    reserveNeoConversation(db, 'other', 1);
    const { schedule } = (await call('schedule.session.create', {
      target,
      cadence: hourly,
      note: 'Previous conversation',
    })) as { schedule: { id: string } };
    const before = pending();
    for (const caller of [neo, human]) {
      for (const action of ['pause', 'resume', 'delete']) {
        expect(
          await call(`schedule.session.${action}`, { scheduleId: schedule.id }, caller)
        ).toEqual({ ok: false, reason: 'not_found: no such schedule.' });
      }
    }
    expect(pending()).toEqual(before);
    expect(scheduler.repo.get(schedule.id)?.status).toBe('active');
  });

  function pausedReminder() {
    reserveNeoConversation(db, 'root', 1);
    const row = scheduler.create({
      target,
      sourceKind: 'reminder',
      sourceId: 'resume',
      note: 'Call',
      cadence: { kind: 'every', everyMs: 60000 },
      createdBySession: 'neo:root',
    });
    return new SessionScheduleRunWriter(db).pause(row)!;
  }

  test('concurrent resumes commit one matching wake', async () => {
    const { id } = pausedReminder();
    const resume = () => call('schedule.session.resume', { scheduleId: id }, human);
    const results = await Promise.all([resume(), resume()]);
    expect(results.filter((result) => (result as { ok: boolean }).ok)).toHaveLength(1);
    const active = scheduler.repo.get(id)!;
    expect(active.status).toBe('active');
    if (!active.pendingJobId || active.nextRunAt === null) throw new Error('Missing wake');
    expect(pending()).toEqual([{ scheduleId: id, runAt: active.nextRunAt }]);
    expect(jobs.getJob(active.pendingJobId)?.runAt).toBe(active.nextRunAt);
  });

  test('resume rolls back a wake when the status update fails', async () => {
    const row = pausedReminder();
    db.exec(
      "CREATE TRIGGER reject_resume BEFORE UPDATE OF status ON session_schedules BEGIN SELECT RAISE(ABORT, 'cannot resume'); END"
    );
    await expect(
      gatewayFor(db).call(sessionScheduleRunWrites, 'resume', row, null)
    ).rejects.toThrow('cannot resume');
    expect(scheduler.repo.get(row.id)).toEqual(row);
    expect(pending()).toEqual([]);
  });

  test('a one-off that expires before the write still needs confirmation', async () => {
    reserveNeoConversation(db, 'root', 1);
    const at = Date.now() - 1000;
    const row = scheduler.create(
      {
        target,
        sourceKind: 'reminder',
        sourceId: 'crossing',
        note: 'Call',
        cadence: { kind: 'once', at },
        createdBySession: 'neo:root',
      },
      at - 60000
    );
    const paused = new SessionScheduleRunWriter(db).pause(row)!;
    expect(await gatewayFor(db).call(sessionScheduleRunWrites, 'resume', paused, null)).toEqual({
      overdueAt: at,
    });
    expect(await call('schedule.session.resume', { scheduleId: row.id }, human)).toMatchObject({
      ok: false,
      overdueAt: at,
    });
    expect(pending()).toEqual([]);
  });

  test('resume refuses stale revisions and a replaced conversation at commit time', async () => {
    const row = pausedReminder();
    const gateway = gatewayFor(db);
    expect(
      await gateway.call(
        sessionScheduleRunWrites,
        'resume',
        { ...row, updatedAt: row.updatedAt - 1 },
        null
      )
    ).toBeNull();
    db.exec('DELETE FROM neo_conversation');
    reserveNeoConversation(db, 'other', 2);
    expect(await gateway.call(sessionScheduleRunWrites, 'resume', row, null)).toBeNull();
    expect(scheduler.repo.get(row.id)).toEqual(row);
    expect(pending()).toEqual([]);
  });

  test('only the local user can confirm the original overdue slot at resume time', async () => {
    reserveNeoConversation(db, 'root', 1);
    const at = Date.now() - 60_000;
    const schedule = scheduler.create(
      {
        target,
        sourceKind: 'reminder',
        sourceId: 'late',
        note: 'Call back',
        cadence: { kind: 'once', at },
        createdBySession: neo.sessionId!,
      },
      at - 60_000
    );
    const input = { scheduleId: schedule.id };
    expect(await call('schedule.session.pause', input, human)).toMatchObject({ ok: true });
    const resume = 'schedule.session.resume';
    const confirmed = { ...input, confirmOverdueAt: at };
    expect(await call(resume, input, human)).toMatchObject({ ok: false, overdueAt: at });
    expect(await call(resume, { ...input, confirmOverdueAt: at + 1 }, human)).toMatchObject({
      ok: false,
    });
    for (const attempt of [input, confirmed]) {
      expect(await call(resume, attempt, neo)).toEqual({
        ok: false,
        reason: 'overdue: only the local user can confirm this reminder.',
      });
    }
    expect(await call(resume, input, { ...neo, sessionId: 'neo:other' })).toEqual({
      ok: false,
      reason: 'not_found: no such schedule.',
    });
    expect(scheduler.repo.get(schedule.id)?.status).toBe('paused');
    expect(pending()).toEqual([]);
    expect(await call(resume, confirmed, human)).toMatchObject({ ok: true });
    expect(pending()).toHaveLength(1);
  });

  function dueReminder() {
    const conversation = crypto.randomUUID();
    const owner = 'neo:' + conversation;
    reserveNeoConversation(db, conversation, 1);
    return scheduler.create(
      {
        target: { adapter: 'hyperneo', id: owner },
        sourceKind: 'direct_reminder',
        sourceId: 'manual',
        note: 'Call',
        cadence: { kind: 'every', everyMs: 60000 },
        createdBySession: owner,
      },
      Date.now() - 120000
    );
  }

  test('pause preserves an existing claim and its right to finish', async () => {
    const schedule = dueReminder();
    const [job] = jobs.dequeue(SESSION_SCHEDULE_FIRE);
    expect(schedule.pendingJobId).toBe(job.id);
    expect(await call('schedule.session.pause', { scheduleId: schedule.id }, human)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^busy:/),
    });
    expect(jobs.isClaimCurrent(job.id, job.claimToken)).toBe(true);
    expect(scheduler.repo.get(schedule.id)?.status).toBe('active');
    expect(
      await gatewayFor(db).call(
        sessionScheduleRunWrites,
        'notify',
        schedule.id,
        job.id,
        job.claimToken,
        Date.now()
      )
    ).toMatchObject({ outcome: 'fired' });
    expect(scheduler.repo.listRuns(schedule.id, 5)).toHaveLength(1);
    expect(await call('schedule.session.pause', { scheduleId: schedule.id }, human)).toMatchObject({
      ok: true,
    });
    expect(pending()).toHaveLength(0);
  });

  test('a queue deletion failure rolls back the pause', async () => {
    const schedule = dueReminder();
    db.exec(
      "CREATE TRIGGER fail_pause BEFORE DELETE ON job_queue BEGIN SELECT RAISE(ABORT, 'cannot remove'); END"
    );
    await expect(gatewayFor(db).call(sessionScheduleRunWrites, 'pause', schedule)).rejects.toThrow(
      'cannot remove'
    );
    expect(scheduler.repo.get(schedule.id)).toEqual(schedule);
    expect(pending()).toHaveLength(1);
  });

  test('pause rechecks current ownership inside its write transaction', async () => {
    const schedule = dueReminder();
    db.exec('DELETE FROM neo_conversation');
    reserveNeoConversation(db, 'other', 2);
    expect(await gatewayFor(db).call(sessionScheduleRunWrites, 'pause', schedule)).toBeNull();
    expect(scheduler.repo.get(schedule.id)).toEqual(schedule);
    expect(pending()).toHaveLength(1);
  });

  test('pause drops the queued wake, resume queues one from now, delete removes both', async () => {
    reserveNeoConversation(db, 'root', 1);
    const { schedule } = (await call('schedule.session.create', {
      target,
      cadence: hourly,
      note: 'x',
    })) as { schedule: { id: string } };
    const scheduleId = schedule.id;
    expect(await call('schedule.session.pause', { scheduleId })).toMatchObject({
      schedule: { status: 'paused', pendingJobId: null },
    });
    expect(pending()).toEqual([]);
    expect(await call('schedule.session.pause', { scheduleId })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^wrong_status/),
    });
    expect(await call('schedule.session.resume', { scheduleId })).toMatchObject({
      schedule: { status: 'active' },
    });
    expect(pending()).toHaveLength(1);
    expect(await call('schedule.session.delete', { scheduleId })).toMatchObject({ ok: true });
    expect(pending()).toEqual([]);
    expect(await call('schedule.session.list', {})).toEqual({ ok: true, schedules: [] });
  });

  test('a source that asks for a cron with no future run is refused, and nothing is queued', () => {
    expect(() =>
      scheduler.create({
        target,
        sourceKind: 'goal',
        sourceId: 'g-past',
        note: null,
        cadence: { kind: 'cron', cron: '0 0 1 1 * 2001', timezone: 'UTC' },
        createdBySession: null,
      })
    ).toThrow(/invalid_cadence/);
    expect(pending()).toEqual([]);
    expect(scheduler.repo.list()).toEqual([]);
  });

  test('a pause that loses the race with a fire reports busy and leaves the schedule active', () => {
    const read = scheduler.create({
      target,
      sourceKind: 'goal',
      sourceId: 'g-race',
      note: null,
      cadence: { kind: 'every', everyMs: 3_600_000 },
      createdBySession: null,
    });
    const refired = jobs.enqueue({
      queue: SESSION_SCHEDULE_FIRE,
      payload: { scheduleId: read.id },
      runAt: Date.now() + 7_200_000,
    });
    scheduler.repo.setPending(read.id, read.pendingJobId, refired.id, refired.runAt);
    expect(new SessionScheduleRunWriter(db).pause(read)).toBeNull();
    expect(scheduler.repo.get(read.id)).toMatchObject({
      status: 'active',
      pendingJobId: refired.id,
    });
  });

  test('startup recovery queues a wake for an active schedule whose job is gone, once', () => {
    const created = scheduler.create({
      target,
      sourceKind: 'goal',
      sourceId: 'g-1',
      note: null,
      cadence: { kind: 'every', everyMs: 3_600_000 },
      createdBySession: null,
    });
    expect(
      scheduler.create({
        target,
        sourceKind: 'goal',
        sourceId: 'g-1',
        note: null,
        cadence: { kind: 'every', everyMs: 60_000 },
        createdBySession: null,
      }).id
    ).toBe(created.id);
    jobs.deleteJob(created.pendingJobId as string);
    expect(pending()).toEqual([]);
    expect(scheduler.recover()).toBe(1);
    expect(scheduler.recover()).toBe(0);
    expect(pending()).toEqual([{ scheduleId: created.id, runAt: created.nextRunAt }]);
  });
});
