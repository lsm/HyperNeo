import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createSessionScheduleOperations } from '../../../../src/lib/scheduler/operations';
import {
  requireValidCadence,
  SessionScheduler,
} from '../../../../src/lib/scheduler/session-schedules';
import { SESSION_SCHEDULE_FIRE } from '../../../../src/lib/job-queue-constants';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry';
import { reserveNeoConversation } from '../../../../src/storage/repositories/neo-conversation-reservation';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway';
import { sessionScheduleRunWrites } from '../../../../src/storage/repositories/session-schedule-run-write';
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
      createOperationRegistry(createSessionScheduleOperations(scheduler)),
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

  const preview = 'schedule.reminder.preview';
  const draft = {
    owner: 'neo:root',
    note: '  Check the report\rKeep details here  ',
    cadence: hourly,
    timezone: 'America/New_York',
  };

  test('binds a journal check to the local owner, source and previewed dates', async () => {
    reserveNeoConversation(db, 'root', 1);
    const goals = new SessionGoalRepository(db);
    const goal = goals.create(draft.owner, { title: 'Read the journal' }, 1);
    const other = goals.create('neo:other', { title: 'Private' }, 1);
    const show = 'schedule.check.preview';
    const input = {
      operation: 'goal.journal.list',
      owner: draft.owner,
      goalId: goal.id,
      cadence: hourly,
      timezone: 'UTC',
    };
    const save = 'schedule.check.save';
    expect(await call(show, { ...input, operation: 'goal.session.update' }, human)).toMatchObject({
      kind: 'failed',
    });
    expect(await call(show, { ...input, goalId: other.id }, human)).toMatchObject({ ok: false });
    expect(
      await call(show, { ...input, cadence: { kind: 'once', at: Date.now() + 60000 } }, human)
    ).toMatchObject({ kind: 'failed' });
    expect(await call(show, input, { ...neo, sessionId: 'neo:other' })).toMatchObject({
      ok: false,
    });
    const result = (await call(show, input, neo)) as {
      preview: { dates: number[]; requestId: string };
    };
    expect(result).toMatchObject({
      ok: true,
      preview: {
        ...input,
        title: goal.title,
        action: 'goal_journal_check',
        executor: 'daemon',
        reporting: 'scheduled',
        evidence: 'journal_cursor',
      },
    });
    const { preview: issued } = result;
    expect(issued.dates[1] - issued.dates[0]).toBe(hourly.everyMs);
    const confirm = { preview: issued, confirmRecurring: true };
    expect(await call(save, confirm, neo)).toMatchObject({
      ok: false,
      reason: 'confirmation_required',
    });
    expect(await call(save, { preview: issued }, human)).toMatchObject({
      ok: false,
      reason: 'confirmation_required',
    });
    for (const patch of [
      { goalId: other.id },
      { cadence: { ...hourly, everyMs: 60000 } },
      { dates: issued.dates.map((at) => at + 1) },
    ]) {
      expect(
        await call(save, { ...confirm, preview: { ...issued, ...patch } }, human)
      ).toMatchObject({ ok: false, reason: 'preview_changed' });
    }
    expect(pending()).toEqual([]);
    const saved = (await call(save, confirm, human)) as {
      schedule: Parameters<typeof revision>[0];
    };
    expect(saved).toMatchObject({
      ok: true,
      created: true,
      schedule: {
        sourceKind: 'goal_journal_check',
        sourceId: JSON.stringify([goal.id, issued.requestId]),
        createdBySession: draft.owner,
        note: goal.title,
        cadence: hourly,
        target: { adapter: 'hyperneo', id: draft.owner },
      },
    });
    expect(await call(save, confirm, human)).toMatchObject({
      ok: true,
      created: false,
      schedule: { id: saved.schedule.id },
    });
    expect(pending()).toEqual([{ scheduleId: saved.schedule.id, runAt: issued.dates[0] }]);
    expect(await call(endReminder, revision(saved.schedule), human)).toMatchObject({
      ok: true,
      schedule: { status: 'done', pendingJobId: null },
    });
    expect(pending()).toEqual([]);
    db.exec('DELETE FROM neo_conversation');
    reserveNeoConversation(db, 'other', Date.now());
    expect(await call(save, confirm, human)).toMatchObject({ ok: false, reason: 'owner_changed' });
    expect(pending()).toHaveLength(0);
  });

  test('preview gives the same direct route to the owner and local client without scheduling', async () => {
    reserveNeoConversation(db, 'root', 1);
    for (const caller of [human, neo]) {
      const result = await call(preview, draft, caller);
      expect(result).toMatchObject({
        ok: true,
        preview: {
          ...draft,
          note: 'Check the report\rKeep details here',
          title: 'Check the report',
          executor: 'daemon',
          action: 'direct_reminder',
          evidence: 'notification_recorded',
          reporting: 'conversation',
          requestId: expect.any(String),
        },
      });
      const { previewAt, dates } = (result as { preview: { previewAt: number; dates: number[] } })
        .preview;
      expect(dates).toEqual([previewAt + hourly.everyMs, previewAt + 2 * hourly.everyMs]);
    }
    expect(scheduler.repo.list()).toHaveLength(0);
    expect(pending()).toEqual([]);
  });

  test('preview shows a single date for one-shot reminders and uses the cron zone', async () => {
    reserveNeoConversation(db, 'root', 1);
    const at = Date.now() + 60000;
    expect(await call(preview, { ...draft, cadence: { kind: 'once', at } })).toMatchObject({
      ok: true,
      preview: { dates: [at] },
    });
    const cadence = { kind: 'cron', cron: '15 7 * * *', timezone: 'Asia/Shanghai' };
    const result = await call(preview, { ...draft, timezone: cadence.timezone, cadence });
    expect(result).toMatchObject({ ok: true, preview: { timezone: cadence.timezone } });
    const { dates } = (result as { preview: { dates: number[] } }).preview;
    expect(dates[1] - dates[0]).toBe(86400000);
    expect(new Date(dates[0]).toISOString().slice(11, 16)).toBe('23:15');
    expect(await call(preview, { ...draft, cadence })).toMatchObject({ ok: false });
  });

  test('preview uses the shared clock and gives actionable cadence errors', async () => {
    const once = { kind: 'once', at: 2000 } as const;
    expect(requireValidCadence(once, 1000)).toEqual({ value: once });
    expect(requireValidCadence(once, 2000)).toHaveProperty('reason');
    reserveNeoConversation(db, 'root', 1);
    for (const [cadence, hint] of [
      [once, 'in the future'],
      [{ kind: 'every', everyMs: 1 }, 'at least one minute'],
      [{ kind: 'cron', cron: '* * * * * *', timezone: draft.timezone }, 'five fields'],
      [{ kind: 'cron', cron: '0 9 * * *', timezone: 'UTC' }, 'match'],
    ] as const)
      expect(await call(preview, { ...draft, cadence }, human)).toMatchObject({
        ok: false,
        reason: expect.stringContaining(hint),
      });
  });

  test('preview refuses missing, stale or unrelated owners and invalid dates', async () => {
    expect(await call(preview, draft)).toMatchObject({ ok: false });
    reserveNeoConversation(db, 'root', 1);
    for (const caller of [
      worker,
      { ...neo, sessionId: 'neo:other' },
      { ...neo, cloneSessionId: 'clone' },
    ])
      expect(await call(preview, draft, caller)).toMatchObject({ ok: false });
    for (const edit of [
      { owner: 'neo:old' },
      { timezone: 'Invalid/Zone' },
      { cadence: { kind: 'once', at: 1 } },
      { cadence: { kind: 'every', everyMs: 1000 } },
      { cadence: { kind: 'every', everyMs: Number.MAX_SAFE_INTEGER } },
      { cadence: { kind: 'cron', cron: '* * * * * *', timezone: draft.timezone } },
    ])
      expect(await call(preview, { ...draft, ...edit }, human)).toMatchObject({ ok: false });
    expect(pending()).toEqual([]);
  });

  test('one preview produces one local reminder even after a repeated save', async () => {
    reserveNeoConversation(db, 'root', 1);
    const at = Date.now() + 60000;
    const response = (await call(preview, { ...draft, cadence: { kind: 'once', at } }, human)) as {
      preview: Record<string, unknown>;
    };
    const input = { preview: response.preview };
    const save = () => call('schedule.reminder.save', input, human);
    const results = await Promise.all([save(), save()]);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ok: true, created: true }),
        expect.objectContaining({ ok: true, created: false }),
      ])
    );
    expect(scheduler.repo.list()).toHaveLength(1);
    expect(pending()).toEqual([{ scheduleId: scheduler.repo.list()[0].id, runAt: at }]);
    expect(scheduler.repo.list()[0]).toMatchObject({
      target: { adapter: 'hyperneo', id: draft.owner },
      sourceKind: 'direct_reminder',
    });
  });

  test('an edit binds the pending revision and keeps the interval clock', async () => {
    reserveNeoConversation(db, 'root', 1);
    const show = async (input: unknown) =>
      ((await call(preview, input, human)) as { preview: { dates: number[] } }).preview;
    const save = (value: unknown, caller = human) =>
      call('schedule.reminder.save', { preview: value, confirmRecurring: true }, caller);
    await save(await show(draft));
    const [row] = scheduler.repo.list();
    const edit = { scheduleId: row.id, updatedAt: row.updatedAt, pendingJobId: row.pendingJobId };
    const changed = { ...draft, edit, note: 'Updated' };
    const plan = await show(changed);
    expect(plan.dates[0]).toBe(row.nextRunAt!);
    expect(await call(preview, changed, neo)).toMatchObject({ ok: false });
    expect(await save(plan, neo)).toMatchObject({ ok: false });
    expect(await save({ ...plan, edit: undefined })).toMatchObject({ ok: false });
    expect(await save({ ...plan, edit: { ...edit, updatedAt: 0 } })).toMatchObject({ ok: false });
    const results = await Promise.all([save(plan), save(plan)]);
    expect(results.filter((r) => (r as { ok: boolean }).ok)).toHaveLength(1);
    expect(scheduler.repo.list()).toEqual([
      expect.objectContaining({ id: row.id, note: 'Updated', nextRunAt: row.nextRunAt }),
    ]);
    expect(pending()).toEqual([{ scheduleId: row.id, runAt: plan.dates[0] }]);
    expect(await call(preview, changed, human)).toMatchObject({ ok: false });
  });

  test('a later clock cannot reopen a settled local day across a time change', async () => {
    const conversation = crypto.randomUUID();
    reserveNeoConversation(db, conversation, 1);
    const local = { ...draft, owner: 'neo:' + conversation };
    const now = Date.parse('2025-03-08T15:00Z');
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      const daily = (cron: string) => ({ kind: 'cron' as const, cron, timezone: draft.timezone });
      const row = scheduler.create(
        {
          sourceKind: 'direct_reminder',
          sourceId: 'daily',
          note: 'Earlier',
          target: { adapter: 'hyperneo', id: local.owner },
          createdBySession: local.owner,
          cadence: daily('0 9 * * *'),
          nudgeEvery: 1,
        },
        now - 7200000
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
      const active = scheduler.repo.get(row.id)!;
      const edit = {
        scheduleId: row.id,
        updatedAt: active.updatedAt,
        pendingJobId: active.pendingJobId,
      };
      const changed = await call(preview, { ...local, edit, cadence: daily('0 11 * * *') }, human);
      const next = Date.parse('2025-03-09T15:00Z');
      clock.mockReturnValue(now - 86400000);
      const rewound = await call(preview, { ...local, edit, cadence: daily('0 11 * * *') }, human);
      expect(rewound).toMatchObject({ ok: true, preview: { dates: [next, next + 86400000] } });
      clock.mockReturnValue(now);
      const equivalent = await call(
        preview,
        { ...local, edit, cadence: daily('0 11,11 * * *') },
        human
      );
      expect(equivalent).toMatchObject({ ok: true, preview: { dates: [next, next + 86400000] } });
      const twice = await call(preview, { ...local, edit, cadence: daily('0 9,11 * * *') }, human);
      expect(twice).toMatchObject({
        ok: true,
        preview: { dates: [Date.parse('2025-03-08T16:00Z'), Date.parse('2025-03-09T13:00Z')] },
      });
      expect(changed).toMatchObject({ ok: true, preview: { dates: [next, next + 86400000] } });
      expect(
        await call(
          'schedule.reminder.save',
          { preview: (changed as { preview: unknown }).preview, confirmRecurring: true },
          human
        )
      ).toMatchObject({ ok: true, created: false });
      expect(pending()).toEqual([{ scheduleId: row.id, runAt: next }]);
      expect(scheduler.repo.listRuns(row.id, 5)).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  test('a claimed job cannot be moved even with a valid edit preview', async () => {
    reserveNeoConversation(db, 'root', 1);
    const show = async (input: unknown) =>
      ((await call(preview, input, human)) as { preview: unknown }).preview;
    const save = (value: unknown) =>
      call('schedule.reminder.save', { preview: value, confirmRecurring: true }, human);
    await save(await show(draft));
    const [row] = scheduler.repo.list();
    const edit = { scheduleId: row.id, updatedAt: row.updatedAt, pendingJobId: row.pendingJobId };
    const changed = await show({
      ...draft,
      edit,
      cadence: { kind: 'once', at: Date.now() + 600000 },
    });
    expect(changed).toBeDefined();
    expect(jobs.reschedulePending(row.pendingJobId!, Date.now() - 100)).toBe(true);
    expect(jobs.dequeue(SESSION_SCHEDULE_FIRE)).toHaveLength(1);
    expect(await save(changed)).toMatchObject({ ok: false });
    expect(scheduler.repo.get(row.id)).toEqual(row);
    expect(pending()).toEqual([]);
  });

  test('repeating a reminder requires a confirmed local save and unchanged timing', async () => {
    reserveNeoConversation(db, 'root', 1);
    const result = (await call(preview, draft)) as { preview: Record<string, unknown> };
    const save = (patch: Record<string, unknown>, caller = human, confirmRecurring = true) =>
      call(
        'schedule.reminder.save',
        { preview: { ...result.preview, ...patch }, confirmRecurring },
        caller
      );
    expect(await save({}, human, false)).toMatchObject({ ok: false });
    expect(await save({}, neo)).toMatchObject({ ok: false });
    const start = Number(result.preview.previewAt);
    const everyMs = hourly.everyMs * 2;
    for (const patch of [
      { note: 'Check the report\rDifferent details' },
      { timezone: 'UTC' },
      { cadence: { kind: 'every', everyMs }, dates: [start + everyMs, start + 2 * everyMs] },
      { requestId: crypto.randomUUID() },
    ])
      expect(await save(patch)).toMatchObject({ ok: false, reason: 'preview_changed' });
    expect(await save({ dates: [10, 20] })).toMatchObject({ ok: false });
    expect(await save({ owner: 'neo:other' })).toMatchObject({ ok: false });
    expect(await save({ title: 'Changed' })).toMatchObject({ ok: false });
    expect(pending()).toEqual([]);
    expect(await save({})).toMatchObject({ ok: true, created: true });
    expect(pending()).toHaveLength(1);
  });

  test('a one-off belongs to the current Neo and never rolls forward after expiry', async () => {
    reserveNeoConversation(db, 'root', 1);
    const at = Date.now() + 60000;
    const result = (await call(preview, { ...draft, cadence: { kind: 'once', at } })) as {
      preview: Record<string, unknown>;
    };
    const save = (caller: OperationCaller, patch: Record<string, unknown> = {}) =>
      call('schedule.reminder.save', { preview: { ...result.preview, ...patch } }, caller);
    for (const caller of [
      worker,
      { ...neo, cloneSessionId: 'clone' },
      { ...neo, sessionId: 'neo:other' },
    ])
      expect(await save(caller)).toMatchObject({ ok: false });
    expect(pending()).toEqual([]);
    expect(await save(neo)).toMatchObject({ ok: true, created: true });
    expect(await save(human)).toMatchObject({ ok: true, created: false });
    expect(await save(neo, { note: 'Check the report\rDifferent details' })).toMatchObject({
      ok: false,
      reason: 'preview_changed',
    });
    expect(pending()).toHaveLength(1);
  });

  test('the original preview expires when its first slot passes', async () => {
    reserveNeoConversation(db, 'root', 1);
    const at = Date.now() + 60000;
    const result = (await call(preview, { ...draft, cadence: { kind: 'once', at } }, human)) as {
      preview: unknown;
    };
    const clock = spyOn(Date, 'now').mockReturnValue(at + 1);
    try {
      expect(
        await call('schedule.reminder.save', { preview: result.preview }, human)
      ).toMatchObject({ ok: false, reason: 'preview_expired' });
      expect(pending()).toEqual([]);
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

  const runNow = 'schedule.reminder.run';
  function upcoming(cadence: Parameters<SessionScheduler['create']>[0]['cadence'] = hourly) {
    const conversation = crypto.randomUUID();
    reserveNeoConversation(db, conversation, Date.now());
    const owner = 'neo:' + conversation;
    const row = scheduler.create({
      sourceKind: 'direct_reminder',
      sourceId: 'manual',
      target: { adapter: 'hyperneo', id: owner },
      createdBySession: owner,
      note: 'Review notes',
      cadence,
      nudgeEvery: 1,
    });
    const revision = {
      scheduleId: row.id,
      updatedAt: row.updatedAt,
      pendingJobId: row.pendingJobId!,
    };
    return { row, revision, confirmed: { ...revision, confirmPeriodAt: row.nextRunAt! } };
  }

  test('running now settles the displayed slot exactly once without shifting the next one', async () => {
    const { row, revision, confirmed } = upcoming();
    expect(await call(runNow, revision, human)).toEqual({
      ok: true,
      recorded: false,
      periodAt: row.nextRunAt,
    });
    expect(scheduler.repo.listRuns(row.id, 10)).toHaveLength(0);
    expect(await call(runNow, confirmed, neo)).toMatchObject({ ok: false });
    expect(await call(runNow, { ...confirmed, updatedAt: 0 }, human)).toMatchObject({ ok: false });
    expect(await call(runNow, { ...confirmed, confirmPeriodAt: 1 }, human)).toMatchObject({
      ok: false,
    });
    const results = await Promise.all([
      call(runNow, confirmed, human),
      call(runNow, confirmed, human),
    ]);
    expect(results.filter((result) => (result as { recorded?: boolean }).recorded)).toHaveLength(1);
    expect(jobs.getJob(revision.pendingJobId)).toBeNull();
    expect(pending()).toEqual([{ scheduleId: row.id, runAt: row.nextRunAt! + hourly.everyMs }]);
    const runs = scheduler.repo.listRuns(row.id, 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ periodAt: row.nextRunAt, outcome: 'fired' });
    expect(runs[0].firedAt).toBeLessThan(row.nextRunAt!);
    expect(db.prepare('SELECT publication_id FROM neo_publications').all()).toEqual([
      { publication_id: runs[0].messageId },
    ]);
    expect(jobs.listJobs({ queue: 'mailbox' })).toHaveLength(0);
  });
  test('a one-time reminder run in advance is finished', async () => {
    const { row, confirmed } = upcoming({ kind: 'once', at: Date.now() + 600000 });
    expect(await call(runNow, confirmed, human)).toMatchObject({ ok: true, recorded: true });
    expect(scheduler.repo.get(row.id)?.status).toBe('done');
    expect(pending()).toHaveLength(0);
  });
  test('resuming a daily reminder cannot reopen tomorrow after running it early', async () => {
    const hour = (new Date().getUTCHours() + 2) % 24;
    const { row, confirmed } = upcoming({
      kind: 'cron',
      cron: '0 ' + hour + ' * * *',
      timezone: 'UTC',
    });
    const byId = { scheduleId: row.id };
    expect(await call(runNow, confirmed, human)).toMatchObject({ ok: true, recorded: true });
    expect(await call('schedule.session.pause', byId, human)).toMatchObject({ ok: true });
    expect(await call('schedule.session.resume', byId, human)).toMatchObject({ ok: true });
    expect(pending()).toEqual([{ scheduleId: row.id, runAt: row.nextRunAt! + 86400000 }]);
  });
  test('edits cannot reopen a slot that was already recorded early', async () => {
    const cadence = { kind: 'cron' as const, cron: '0 0 * * *', timezone: 'UTC' };
    const { row, confirmed } = upcoming(cadence);
    expect(await call(runNow, confirmed, human)).toMatchObject({ recorded: true });
    const current = scheduler.repo.get(row.id)!;
    const edit = {
      scheduleId: row.id,
      updatedAt: current.updatedAt,
      pendingJobId: current.pendingJobId,
    };
    const change = (rule: unknown) =>
      call(
        preview,
        {
          ...draft,
          owner: row.createdBySession,
          timezone: 'UTC',
          cadence: rule,
          edit,
        },
        human
      );
    expect(await change({ kind: 'once', at: row.nextRunAt })).toMatchObject({ ok: false });
    const next = row.nextRunAt! + 3600000;
    expect(await change({ ...cadence, cron: '0 0,1 * * *' })).toMatchObject({
      ok: true,
      preview: { dates: [next, row.nextRunAt! + 86400000] },
    });
    const later = (await change({ ...cadence, cron: '0 1 * * *' })) as { preview: unknown };
    const save = { preview: later.preview, confirmRecurring: true };
    expect(await call('schedule.reminder.save', save, human)).toMatchObject({ ok: true });
    const byId = { scheduleId: row.id };
    expect(await call('schedule.session.pause', byId, human)).toMatchObject({ ok: true });
    expect(await call('schedule.session.resume', byId, human)).toMatchObject({ ok: true });
    expect(pending()).toEqual([{ scheduleId: row.id, runAt: next + 86400000 }]);
  });
  test('a claim or an owner change invalidates the confirmation', async () => {
    const { row, confirmed } = upcoming();
    jobs.reschedulePending(confirmed.pendingJobId, Date.now() - 1);
    expect(jobs.dequeue(SESSION_SCHEDULE_FIRE)).toHaveLength(1);
    expect(await call(runNow, confirmed, human)).toMatchObject({ ok: false });
    db.exec('DELETE FROM neo_conversation');
    reserveNeoConversation(db, 'other', Date.now());
    expect(await call(runNow, confirmed, human)).toMatchObject({ ok: false });
    expect(scheduler.repo.listRuns(row.id, 1)).toHaveLength(0);
    expect(db.prepare('SELECT publication_id FROM neo_publications').all()).toHaveLength(0);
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
        nudgeEvery: 1,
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
        nudgeEvery: 1,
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
      nudgeEvery: 4,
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
      nudgeEvery: 1,
      createdBySession: 'neo:root',
    });
    return scheduler.pause(row)!;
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
        nudgeEvery: 1,
        createdBySession: 'neo:root',
      },
      at - 60000
    );
    const paused = scheduler.pause(row)!;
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
        nudgeEvery: 1,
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
        nudgeEvery: 1,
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
        nudgeEvery: 4,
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
      nudgeEvery: 4,
      createdBySession: null,
    });
    const refired = jobs.enqueue({
      queue: SESSION_SCHEDULE_FIRE,
      payload: { scheduleId: read.id },
      runAt: Date.now() + 7_200_000,
    });
    scheduler.repo.setPending(read.id, read.pendingJobId, refired.id, refired.runAt);
    expect(scheduler.pause(read)).toBeNull();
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
      nudgeEvery: 4,
      createdBySession: null,
    });
    expect(
      scheduler.create({
        target,
        sourceKind: 'goal',
        sourceId: 'g-1',
        note: null,
        cadence: { kind: 'every', everyMs: 60_000 },
        nudgeEvery: 4,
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
