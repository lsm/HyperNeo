import { describe, expect, spyOn, test } from 'bun:test';
import { GOAL_SESSION_CYCLE, NEO_GOAL_CYCLE } from '@hyperneo/prompts';
import { GOAL_PLACE } from '../../../../src/lib/goals/goal-round-admit.ts';
import { NeoGoalAskLink } from '../../../../src/lib/neo/goal-ask-link.ts';
import { createSessionGoalOperations } from '../../../../src/lib/goals/session-goal-operations.ts';
import { SessionGoalSchedules } from '../../../../src/lib/goals/session-goal-schedules.ts';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules.ts';
import { createSessionScheduleFire } from '../../../../src/lib/scheduler/session-schedule-fire.ts';
import { createSessionScheduleOperations } from '../../../../src/lib/scheduler/operations.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract.ts';
import { listOperationSummaries } from '../../../../src/lib/operations/discovery.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { McpAuditLogRepository } from '../../../../src/storage/repositories/mcp-audit-log-repository.ts';
import { SessionRepository } from '../../../../src/storage/repositories/session-repository.ts';
import { SpaceGoalRepository } from '../../../../src/storage/repositories/space-goal-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { runMigration420 } from '../../../../src/storage/schema/m420-neo-ask-goal.ts';

const neo: OperationCaller = { source: 'mcp', sessionId: 'neo:root', role: 'neo' };
const human: OperationCaller = { source: 'rpc' };

describe('ask goal-link upgrade', () => {
  test('old asks survive reruns and deleting a goal leaves its asks unlinked', () => {
    const db = new Database(':memory:');
    db.exec(
      "PRAGMA foreign_keys = ON; CREATE TABLE space_goals(id TEXT PRIMARY KEY); CREATE TABLE neo_asks(id TEXT PRIMARY KEY); INSERT INTO neo_asks VALUES ('old'); INSERT INTO space_goals VALUES ('goal')"
    );
    runMigration420(db);
    runMigration420(db);
    expect(db.prepare('SELECT wake_schedule FROM space_goals').get()).toEqual({
      wake_schedule: null,
    });
    expect(db.prepare('SELECT * FROM neo_asks').all()).toEqual([{ id: 'old', goal_id: null }]);
    db.exec("UPDATE neo_asks SET goal_id = 'goal'; DELETE FROM space_goals WHERE id = 'goal'");
    expect(db.prepare('SELECT goal_id FROM neo_asks').get()).toEqual({ goal_id: null });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  });
});

function setup(
  packs: NeoPack[] = [],
  mandateChange?: (ref: string, revision: string | null) => Promise<string | null>
) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const audited: string[] = [];
  const auditLog = new McpAuditLogRepository(db);
  const goals = new SessionGoalRepository(db);
  const scheduler = new SessionScheduler(db, new JobQueueRepository(db));
  const canReturn = (sessionId: string) => sessionId.startsWith('goal-session-');
  const parentProblem = async (sessionId: string) =>
    canReturn(sessionId) || sessionId === 'moved'
      ? ('child' as const)
      : sessionId === 'archived'
        ? ('inactive' as const)
        : null;
  const schedules = new SessionGoalSchedules(
    goals,
    new NeoAskTodoRepository(db),
    scheduler,
    () => packs,
    canReturn,
    mandateChange
  );
  scheduler.registerSource(schedules);
  const sessions = ['neo:root', 'neo:other', 'plain', 'moved', 'archived'];
  const started: { parentSessionId: string; title: string }[] = [];
  const released: string[] = [];
  const statusChanges: string[] = [];
  const ops = createSessionGoalOperations({
    goals,
    schedules,
    askLink: new NeoGoalAskLink(new NeoAskTodoRepository(db)),
    statusChanged: (goal) => statusChanges.push(goal.status),
    sessionExists: (sessionId) => sessions.includes(sessionId),
    parentProblem,
    canReturn,
    releaseSession: async (sessionId) => {
      released.push(sessionId);
    },
    startSession: async (parentSessionId, title) => {
      started.push({ parentSessionId, title });
      sessions.push(`goal-session-${started.length}`);
      return `goal-session-${started.length}`;
    },
    audit: (caller, toolName, summary) => {
      audited.push(toolName);
      auditLog.createEntry({
        sessionId: caller.sessionId,
        toolName,
        paramsSummary: JSON.stringify(summary),
      });
    },
  });
  const call = (name: string, input: unknown, caller: OperationCaller = neo) => {
    const op = ops.find((item) => item.name === name)!;
    return op.execute(op.inputSchema.parse(input), caller) as Promise<Record<string, any>>;
  };
  return {
    db,
    call,
    audited,
    scheduler,
    goals,
    schedules,
    started,
    released,
    ops,
    sessions,
    statusChanges,
  };
}

describe('goal creation from an ask', () => {
  const openAsk = (db: Database, id: string, sessionId = 'neo:root') =>
    new NeoAskTodoRepository(db).openAsk({
      id,
      projectId: null,
      sessionId,
      originMessageId: null,
      title: 'Grow',
      request: 'Grow',
      createdAt: 1,
    });
  const draft = { title: 'Grow', doneTest: 'Public' };

  test.each([false, true])('links the ask to the goal (own session: %s)', async (ownSession) => {
    const { db, call } = setup();
    try {
      openAsk(db, 'ask');
      const created = await call('goal.session.create', { ...draft, askId: 'ask', ownSession });
      expect(created.accepted).toBe(true);
      expect(new NeoAskTodoRepository(db).getAsk('ask')?.goalId).toBe(created.goal.id);
    } finally {
      db.close();
    }
  });

  test.each([
    ['missing', 'ask_not_found'],
    ['settled', 'ask_settled'],
    ['foreign', 'ask_not_found'],
    ['taken', 'ask_has_goal'],
  ])('refuses a %s ask and creates no goal', async (kind, reason) => {
    const { db, call } = setup();
    try {
      const asks = new NeoAskTodoRepository(db);
      if (kind !== 'missing') openAsk(db, 'ask', kind === 'foreign' ? 'neo:other' : 'neo:root');
      if (kind === 'settled') asks.settleAsk(asks.getAsk('ask')!, 'done', 'Closed', 2);
      if (kind === 'taken') await call('goal.session.create', { ...draft, askId: 'ask' });
      const before = (await call('goal.session.list', {})).goals.length;
      const linked = asks.getAsk('ask')?.goalId;
      expect(await call('goal.session.create', { ...draft, askId: 'ask' })).toEqual({
        accepted: false,
        reason: expect.stringContaining(reason),
      });
      expect((await call('goal.session.list', {})).goals).toHaveLength(before);
      expect(asks.getAsk('ask')?.goalId).toBe(linked);
    } finally {
      db.close();
    }
  });

  test('an ask that settles while the goal session starts refuses and releases that session', async () => {
    const f = setup();
    try {
      const asks = new NeoAskTodoRepository(f.db);
      openAsk(f.db, 'ask');
      f.started.push = (...args) => {
        asks.settleAsk(asks.getAsk('ask')!, 'done', 'Closed', 2);
        return Array.prototype.push.apply(f.started, args);
      };
      expect(
        await f.call('goal.session.create', { ...draft, askId: 'ask', ownSession: true })
      ).toEqual({ accepted: false, reason: expect.stringContaining('ask_settled') });
      expect(f.released).toEqual(['goal-session-1']);
      expect(
        (await f.call('goal.session.list', { ownerSessionId: 'goal-session-1' })).goals
      ).toEqual([]);
    } finally {
      f.db.close();
    }
  });
});

describe('session goal detail reads', () => {
  test('get and list project the persisted what-works note without changing it', async () => {
    const { db, call } = setup();
    try {
      const created = await call('goal.session.create', {
        title: 'Publish guide',
        doneTest: 'Public',
      });
      expect(created.goal.worksNote).toBeNull();
      db.prepare('UPDATE neo_goals SET works_note = ? WHERE id = ?').run(
        'Concrete examples work',
        created.goal.id
      );
      expect((await call('goal.session.get', { goalId: created.goal.id })).goal.worksNote).toBe(
        'Concrete examples work'
      );
      expect((await call('goal.session.list', {})).goals[0].worksNote).toBe(
        'Concrete examples work'
      );
      expect(
        db.prepare('SELECT works_note FROM neo_goals WHERE id = ?').get(created.goal.id)
      ).toEqual({ works_note: 'Concrete examples work' });
    } finally {
      db.close();
    }
  });
});

describe('goals that run in rounds', () => {
  test('a goal created with a planner and a sink keeps both and is placed', async () => {
    const { db, call } = setup();
    try {
      const planner = { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' };
      const sink = { id: 'neo.todo', settings: { target: { verb: 'start', adapter: 'hyperneo' } } };
      const created = await call('goal.session.create', {
        title: 'Ten paying users',
        doneTest: 'Ten invoices paid',
        planner,
        sink,
      });
      expect(created.goal).toMatchObject({ planner, sink });
      expect((await call('goal.session.get', { goalId: created.goal.id })).goal).toMatchObject({
        planner,
        sink,
      });
      expect(
        new JobQueueRepository(db).listJobs({ queue: GOAL_PLACE }).map((job) => job.payload)
      ).toEqual([{ goalId: created.goal.id }]);
    } finally {
      db.close();
    }
  });
});

describe('goal mandate reconciliation facts', () => {
  test('changed mandates remain read-only until the owner reconciles the returned revision', async () => {
    const seen: { ref: string; revision: string | null }[] = [];
    const revision = 'confirmed-home-commit';
    const { db, call } = setup([], async (ref, base) => {
      seen.push({ ref, revision: base });
      return base === revision ? null : revision;
    });
    try {
      const goal = (
        await call('goal.session.create', {
          title: 'Guide',
          doneTest: 'Published',
          mandateRef: 'projects/guide/mandate.md#readers',
          mandateRev: 'old-home-commit',
        })
      ).goal;
      const first = await call('goal.facts', { goalId: goal.id });
      expect(
        first.facts.lines.some(
          (line: string) => line.startsWith('Mandate changed:') && line.includes(revision)
        )
      ).toBe(true);
      expect(await call('goal.facts', { goalId: goal.id })).toEqual(first);
      expect((await call('goal.session.get', { goalId: goal.id })).goal.mandateRev).toBe(
        'old-home-commit'
      );
      expect(seen).toEqual([
        { ref: goal.mandateRef, revision: 'old-home-commit' },
        { ref: goal.mandateRef, revision: 'old-home-commit' },
      ]);
      await call('goal.session.update', { goalId: goal.id, mandateRev: revision });
      const after = await call('goal.facts', { goalId: goal.id });
      expect(after.facts.digest).not.toBe(first.facts.digest);
      expect(after.facts.lines.some((line: string) => line.startsWith('Mandate changed:'))).toBe(
        false
      );
      expect(db.prepare('SELECT facts_lines FROM neo_goals WHERE id=?').get(goal.id)).toEqual({
        facts_lines: null,
      });
    } finally {
      db.close();
    }
  });
});

describe('goal what-works compaction', () => {
  test('cursor write failure rolls the note and cursor back together', async () => {
    const { db, call } = setup();
    try {
      const goal = (await call('goal.session.create', { title: 'Guide', doneTest: 'Published' }))
        .goal;
      await call('goal.journal.append', {
        goalId: goal.id,
        done: 'Read',
        effect: 'Learned',
        worked: 'Examples',
      });
      db.exec(
        "CREATE TRIGGER refuse_compaction BEFORE UPDATE OF works_note_through ON neo_goals BEGIN SELECT RAISE(ABORT,'synthetic cursor failure'); END"
      );
      await expect(
        call('goal.session.update', { goalId: goal.id, worksNote: 'Examples help' })
      ).rejects.toThrow('synthetic cursor failure');
      expect(
        db.prepare('SELECT works_note,works_note_through FROM neo_goals WHERE id=?').get(goal.id)
      ).toEqual({ works_note: null, works_note_through: null });
      expect((await call('goal.journal.list', { goalId: goal.id })).entries).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

describe('goal-owned schedules', () => {
  test.each(['goal', 'goal_review'])(
    'startup does not restore a deleted %s schedule',
    async (kind) => {
      const { db, call, scheduler, goals, schedules } = setup();
      try {
        const goal = (
          await call('goal.session.create', { title: 'Deleted wake', doneTest: 'Done' })
        ).goal;
        const row = scheduler.repo.getBySource(kind, goal.id)!;
        const remove = createSessionScheduleOperations(scheduler).find(
          (op) => op.name === 'schedule.session.delete'
        )!;
        expect(
          await remove.execute(remove.inputSchema.parse({ scheduleId: row.id }), neo)
        ).toMatchObject({ ok: true });
        for (const existing of await goals.listScheduled()) schedules.reconcile(existing);
        expect(scheduler.repo.getBySource(kind, goal.id)).toBeNull();
        const other = kind === 'goal' ? 'goal_review' : 'goal';
        expect(scheduler.repo.getBySource(other, goal.id)?.status).toBe('active');
      } finally {
        db.close();
      }
    }
  );
  test('startup reconciliation preserves individually paused schedules', async () => {
    const { db, call, scheduler, goals, schedules } = setup();
    try {
      const goal = (await call('goal.session.create', { title: 'Paused wakes', doneTest: 'Done' }))
        .goal;
      const ids = ['goal', 'goal_review'].map((kind) => {
        const row = scheduler.repo.getBySource(kind, goal.id)!;
        expect(scheduler.pause(row)?.status).toBe('paused');
        return row.id;
      });
      for (const existing of await goals.listScheduled()) schedules.reconcile(existing);
      for (const id of ids)
        expect(scheduler.repo.get(id)).toMatchObject({ id, status: 'paused', pendingJobId: null });
    } finally {
      db.close();
    }
  });
  test('review cadence changes appear in the session audit log', async () => {
    const { db, call } = setup();
    try {
      const goal = (await call('goal.session.create', { title: 'Audit goal', doneTest: 'Done' }))
        .goal;
      const updated = await call('goal.session.update', {
        goalId: goal.id,
        reviewCadence: { kind: 'every', everyMs: 120_000 },
      });
      expect(updated.accepted).toBe(true);
      const entry = new McpAuditLogRepository(db)
        .listBySession('neo:root')
        .find((item) => item.toolName === 'goal.session.update');
      expect(entry?.paramsSummary && JSON.parse(entry.paramsSummary)).toMatchObject({
        goalId: goal.id,
        fields: ['reviewCadence'],
      });
    } finally {
      db.close();
    }
  });
  test('startup reconciliation does not rearm finished goal schedules', async () => {
    const { db, call, scheduler, goals, schedules } = setup();
    try {
      const goal = (await call('goal.session.create', { title: 'Existing', doneTest: 'Done' }))
        .goal;
      const ids = ['goal', 'goal_review'].map((kind) => {
        const row = scheduler.repo.getBySource(kind, goal.id)!;
        scheduler.pause(row);
        expect(scheduler.repo.setStatus(row.id, 'paused', 'done', null, null)).toBe(true);
        return row.id;
      });
      for (const existing of await goals.listScheduled()) schedules.reconcile(existing);
      for (const id of ids)
        expect(scheduler.repo.get(id)).toMatchObject({ id, status: 'done', pendingJobId: null });
    } finally {
      db.close();
    }
  });
  test('a goal assigned to an ordinary top-level session has no review schedule', async () => {
    const { db, call, scheduler } = setup();
    try {
      const created = await call(
        'goal.session.create',
        {
          ownerSessionId: 'plain',
          title: 'Assigned goal',
          doneTest: 'Done',
        },
        human
      );
      expect(created.accepted).toBe(true);
      expect(scheduler.repo.getBySource('goal', created.goal.id)).not.toBeNull();
      expect(scheduler.repo.getBySource('goal_review', created.goal.id)).toBeNull();
      await call(
        'goal.session.update',
        { ownerSessionId: 'plain', goalId: created.goal.id, status: 'paused' },
        human
      );
      await call(
        'goal.session.update',
        { ownerSessionId: 'plain', goalId: created.goal.id, status: 'active' },
        human
      );
      expect(scheduler.repo.getBySource('goal_review', created.goal.id)).toBeNull();
    } finally {
      db.close();
    }
  });
  test('an existing active goal gains a review schedule during reconciliation', async () => {
    const { db, call, scheduler, goals, schedules } = setup();
    try {
      const goal = (await call('goal.session.create', { title: 'Existing', doneTest: 'Done' }))
        .goal;
      scheduler.delete(scheduler.repo.getBySource('goal_review', goal.id)!);
      db.prepare(
        "UPDATE neo_goals SET wake_schedule = json_remove(wake_schedule, '$.reviewCadence') WHERE id = ?"
      ).run(goal.id);
      for (const existing of await goals.listScheduled()) schedules.reconcile(existing);
      expect(scheduler.repo.getBySource('goal_review', goal.id)).toMatchObject({
        status: 'active',
        cadence: { kind: 'every', everyMs: 86_400_000 },
      });
    } finally {
      db.close();
    }
  });
  test('a failed first review schedule creation is retried on startup', async () => {
    const { db, call, scheduler, goals, schedules } = setup();
    try {
      const goal = (await call('goal.session.create', { title: 'Legacy', doneTest: 'Done' })).goal;
      scheduler.delete(scheduler.repo.getBySource('goal_review', goal.id)!);
      db.prepare(
        "UPDATE neo_goals SET wake_schedule = json_remove(wake_schedule, '$.reviewCadence') WHERE id = ?"
      ).run(goal.id);
      db.exec(
        "CREATE TRIGGER fail_review BEFORE INSERT ON session_schedules WHEN NEW.source_kind = 'goal_review' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END"
      );
      expect(() => schedules.reconcile(goal)).toThrow('synthetic failure');
      db.exec('DROP TRIGGER fail_review');
      schedules.reconcile(goal);
      expect(scheduler.repo.getBySource('goal_review', goal.id)?.status).toBe('active');
    } finally {
      db.close();
    }
  });
  test('puts the full cycle only in goal wake content, preserving cadence and identity', async () => {
    const { db, call, scheduler, schedules } = setup();
    try {
      const goal = (
        await call('goal.session.create', {
          title: 'Standing outcome',
          doneTest: 'Measured outcome',
          cadence: { kind: 'every', everyMs: 900000 },
          nudgeEvery: 2,
        })
      ).goal;
      const row = scheduler.repo.getBySource('goal', goal.id)!;
      expect(row).toMatchObject({ cadence: { kind: 'every', everyMs: 900000 }, nudgeEvery: 2 });
      for (const nudge of [false, true]) {
        const message = schedules.message(goal.id, { summary: 'A measured change', nudge });
        expect(message?.startsWith(`${NEO_GOAL_CYCLE}\n\nGoal`)).toBe(true);
        expect(message).toContain(`goalId ${goal.id}`);
        expect(message).toContain(`runId schedule:${row.id}:${row.nextRunAt}`);
      }
      expect(
        scheduler
          .source('reminder')!
          .message('reminder', { summary: 'Only this reminder', nudge: false })
      ).toBe('Only this reminder');
    } finally {
      db.close();
    }
  });

  test.each(['completed', 'archived', 'schedule_deleted', 'goal_deleted'] as const)(
    '%s during fact collection retires the wake without a failed delivery',
    async (change) => {
      const { db, call, scheduler, schedules } = setup();
      const goal = (await call('goal.session.create', { title: 'Ship', doneTest: 'Released' }))
        .goal;
      const row = scheduler.repo.getBySource('goal', goal.id)!;
      const jobs = new JobQueueRepository(db);
      const job = jobs.getJob(row.pendingJobId!)!;
      const clock = spyOn(Date, 'now').mockReturnValue(row.nextRunAt!);
      const deliveries: string[] = [];
      scheduler.registerSource({
        kind: 'goal',
        facts: async (id) => {
          const facts = await schedules.facts(id);
          if (change === 'schedule_deleted') scheduler.delete(scheduler.repo.get(row.id)!);
          else if (change === 'goal_deleted')
            db.prepare('DELETE FROM neo_goals WHERE id = ?').run(id);
          else await call('goal.session.update', { goalId: id, status: change });
          return facts;
        },
        message: (id, change) => schedules.message(id, change),
      });
      try {
        const handler = createSessionScheduleFire({
          scheduler,
          status: async () => 'done',
          deliver: async (_schedule, _messageId, text) => {
            deliveries.push(text);
          },
        });
        expect(await handler(job)).toEqual({ outcome: 'source_gone' });
        expect(deliveries).toEqual([]);
        if (change === 'goal_deleted')
          expect(scheduler.repo.get(row.id)).toMatchObject({ status: 'done', pendingJobId: null });
        else {
          expect(scheduler.repo.get(row.id)).toBeNull();
          expect(db.prepare('SELECT facts_lines FROM neo_goals WHERE id = ?').get(goal.id)).toEqual(
            {
              facts_lines: null,
            }
          );
        }
      } finally {
        clock.mockRestore();
        db.close();
      }
    }
  );
  test.each([false, true])(
    'reactivating after target_gone restores wakes (pause first: %s)',
    async (pauseFirst) => {
      const { db, call, scheduler } = setup();
      const jobs = new JobQueueRepository(db);
      let now = Date.now();
      const clock = spyOn(Date, 'now').mockImplementation(() => now);
      let available = false;
      const messages: string[] = [];
      try {
        const cadence = { kind: 'every', everyMs: 120000 };
        const goal = (
          await call('goal.session.create', {
            title: 'Return to the guide',
            doneTest: 'Published',
            cadence,
            nudgeEvery: 7,
          })
        ).goal;
        const handler = createSessionScheduleFire({
          scheduler,
          status: async () => (available ? 'done' : 'not_open'),
          deliver: async (_schedule, _messageId, text) => {
            messages.push(text);
          },
        });
        const fire = () => {
          const schedule = scheduler.repo.getBySource('goal', goal.id)!;
          now = schedule.nextRunAt!;
          return handler(jobs.getJob(schedule.pendingJobId!)!);
        };
        const before = scheduler.repo.getBySource('goal', goal.id)!;
        expect(await fire()).toEqual({ outcome: 'target_gone' });
        expect(scheduler.repo.get(before.id)?.status).toBe('done');
        expect(messages).toEqual([]);
        available = true;
        if (pauseFirst) await call('goal.session.update', { goalId: goal.id, status: 'paused' });
        await call('goal.session.update', { goalId: goal.id, status: 'active' });
        const after = scheduler.repo.getBySource('goal', goal.id)!;
        expect(after).toMatchObject({ status: 'active', cadence, nudgeEvery: 7 });
        expect(after.pendingJobId).not.toBeNull();
        expect(await fire()).toEqual({ outcome: 'fired' });
        expect(messages).toHaveLength(1);
        expect(messages[0]).toContain('Return to the guide');
      } finally {
        clock.mockRestore();
        db.close();
      }
    }
  );
  test.each(['completed', 'archived'] as const)(
    'reopening a %s goal preserves its configured cadence and nudge interval',
    async (status) => {
      const { db, call, scheduler } = setup();
      const cadence = { kind: 'cron', cron: '0 9 * * *', timezone: 'UTC' };
      const goal = (
        await call('goal.session.create', {
          title: 'Daily guide',
          doneTest: 'Published',
          cadence,
          nudgeEvery: 7,
        })
      ).goal;
      const before = scheduler.repo.getBySource('goal', goal.id)!;
      await call('goal.session.update', { goalId: goal.id, status });
      expect(scheduler.repo.get(before.id)).toBeNull();
      await call('goal.session.update', { goalId: goal.id, status: 'active' });
      const after = scheduler.repo.getBySource('goal', goal.id)!;
      expect(after.id).not.toBe(before.id);
      expect(after).toMatchObject({ cadence, nudgeEvery: 7, status: 'active' });
      db.close();
    }
  );
  test('reads, busy skips and failed delivery preserve facts_lines until a confirmed wake', async () => {
    const { db, call, scheduler } = setup();
    const jobs = new JobQueueRepository(db);
    let now = Date.now();
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    let busy = false;
    let failed = false;
    try {
      const goal = (await call('goal.session.create', { title: 'Ship', doneTest: 'Released' }))
        .goal;
      const handler = createSessionScheduleFire({
        scheduler,
        status: async () => (busy ? 'running' : 'done'),
        deliver: async () => {
          if (failed) throw new Error('offline');
        },
      });
      const fire = () => {
        const schedule = scheduler.repo.getBySource('goal', goal.id)!;
        now = schedule.nextRunAt!;
        return handler(jobs.getJob(schedule.pendingJobId!)!);
      };
      const stored = () =>
        (
          db.prepare('SELECT facts_lines FROM neo_goals WHERE id = ?').get(goal.id) as {
            facts_lines: string | null;
          }
        ).facts_lines;
      await call('goal.facts', { goalId: goal.id });
      expect(stored()).toBeNull();
      await fire();
      const baseline = stored();
      expect(JSON.parse(baseline!)).toContain('Progress: 0');
      await call('goal.session.update', { goalId: goal.id, progress: 20 });
      const delta = (await call('goal.facts', { goalId: goal.id })).facts;
      expect(delta.summary).toBe('- Progress: 0\n+ Progress: 20');
      expect(stored()).toBe(baseline);
      busy = true;
      expect(await fire()).toEqual({ outcome: 'skipped_busy' });
      expect(stored()).toBe(baseline);
      busy = false;
      failed = true;
      await expect(fire()).rejects.toThrow('offline');
      expect(stored()).toBe(baseline);
      expect((await call('goal.facts', { goalId: goal.id })).facts).toEqual(delta);
      failed = false;
      expect(await fire()).toEqual({ outcome: 'fired' });
      expect(JSON.parse(stored()!)).toContain('Progress: 20');
      expect((await call('goal.facts', { goalId: goal.id })).facts.summary).toBe('');
    } finally {
      clock.mockRestore();
      db.close();
    }
  });
  test('linked asks, todos, pack PRs and answered questions change the same facts Neo reads', async () => {
    let state = 'open';
    const { db, call, schedules } = setup([
      {
        id: 'coding',
        describe: 'Coding',
        instructions: () => null,
        snapshotRows: () => [
          { todoId: 'linked', pr: 'verify/demo#8', state },
          { todoId: 'unrelated', pr: 'verify/demo#9', state },
        ],
      },
    ]);
    const goal = (await call('goal.session.create', { title: 'Ship', doneTest: 'Released' })).goal;
    const asks = new NeoAskTodoRepository(db);
    asks.openAsk({
      id: 'ask',
      goalId: goal.id,
      projectId: null,
      sessionId: 'neo:root',
      originMessageId: null,
      title: 'Release',
      topic: 'OAP',
      request: 'Ship',
      createdAt: 1,
    });
    asks.openAsk({
      id: 'plain',
      goalId: goal.id,
      projectId: null,
      sessionId: 'neo:root',
      originMessageId: null,
      title: 'Notes',
      request: 'Write notes',
      createdAt: 1,
    });
    asks.addTodo(
      'linked',
      'ask',
      { title: 'Merge', doneWhen: 'Merged', check: null, instruction: null, named: null },
      1
    );
    const question = asks.askQuestion(
      'q',
      'ask',
      {
        text: 'Ship now?',
        kind: 'yesno',
        options: null,
        multiple: false,
        noLabel: 'No',
        yesLabel: 'Yes',
      },
      1
    );
    const before = (await call('goal.facts', { goalId: goal.id })).facts;
    expect(before.lines).toContain('Ask ask topic=OAP "Release": open');
    expect(before.lines).toContain('Ask plain topic=none "Notes": open');
    expect(before.lines).toContain('Todo linked "Merge": todo');
    expect(before.summary).toContain('verify/demo#8');
    expect(before.summary).not.toContain('verify/demo#9');
    expect(before.summary).not.toContain('Ship now?');
    (await schedules.facts(goal.id))!.commit();
    state = 'merged';
    asks.answerQuestion(question, 'yes', 'button', 2);
    const after = (await call('goal.facts', { goalId: goal.id })).facts;
    expect(after.digest).not.toBe(before.digest);
    expect(after.summary).toContain('"state":"merged"');
    expect(after.summary).toContain('Answer q "Ship now?": "yes"');
    expect(after.summary).not.toContain('Todo linked');
    db.close();
  });
  test('one schedule follows pause, resume, completion and reopening', async () => {
    const { db, call, scheduler, schedules } = setup();
    const goal = (await call('goal.session.create', { title: 'Ship', doneTest: 'Released' })).goal;
    const first = scheduler.repo.getBySource('goal', goal.id)!;
    expect(first).toMatchObject({
      target: { adapter: 'hyperneo', id: 'neo:root' },
      cadence: { kind: 'every', everyMs: 3600000 },
      nudgeEvery: 4,
      status: 'active',
    });
    schedules.sync(goal);
    expect(scheduler.repo.getBySource('goal', goal.id)?.id).toBe(first.id);
    scheduler.pause(first);
    await call('goal.session.update', { goalId: goal.id, progress: 20 });
    expect(scheduler.repo.get(first.id)?.status).toBe('paused');
    await call('goal.session.update', { goalId: goal.id, status: 'active' });
    await call('goal.session.update', { goalId: goal.id, status: 'paused' });
    expect(scheduler.repo.get(first.id)).toMatchObject({ status: 'paused', pendingJobId: null });
    await call('goal.session.update', { goalId: goal.id, status: 'active' });
    expect(scheduler.repo.get(first.id)).toMatchObject({
      status: 'active',
      pendingJobId: expect.any(String),
    });
    await call('goal.session.update', { goalId: goal.id, status: 'completed' });
    expect(scheduler.repo.get(first.id)).toBeNull();
    expect(await schedules.facts(goal.id)).toBeNull();
    await call('goal.session.update', { goalId: goal.id, status: 'active' });
    expect(scheduler.repo.getBySource('goal', goal.id)?.status).toBe('active');
    await call('goal.session.update', { goalId: goal.id, status: 'archived' });
    expect(scheduler.repo.getBySource('goal', goal.id)).toBeNull();
    db.close();
  });

  test('each status change reports the updated goal once, and other edits report nothing', async () => {
    const { db, call, statusChanges } = setup();
    const goal = (await call('goal.session.create', { title: 'Ship', doneTest: 'Released' })).goal;
    await call('goal.session.update', { goalId: goal.id, progress: 20 });
    await call('goal.session.update', { goalId: goal.id, status: 'archived' });
    await call('goal.session.update', { goalId: goal.id, status: 'active' });
    expect(statusChanges).toEqual(['archived', 'active']);
    db.close();
  });

  test('invalid cadence creates neither a goal nor a job; facts are scoped and reads preserve the delta', async () => {
    const { db, call, goals, schedules } = setup();
    expect(
      await call('goal.session.create', {
        title: 'Ship',
        doneTest: 'Released',
        cadence: { kind: 'every', everyMs: 1000 },
      })
    ).toMatchObject({ accepted: false, reason: expect.stringContaining('invalid_cadence') });
    expect(goals.list('neo:root', false)).toEqual([]);
    const goal = (await call('goal.session.create', { title: 'Ship', metrics: { z: 0, a: 1 } }))
      .goal;
    const first = await call('goal.facts', { goalId: goal.id });
    expect(first.facts.lines).toEqual(['Metric a: 1', 'Metric z: 0', 'Progress: 0']);
    expect(await call('goal.facts', { goalId: goal.id })).toEqual(first);
    expect(
      await call(
        'goal.facts',
        { goalId: goal.id },
        { source: 'mcp', role: 'neo', sessionId: 'neo:other' }
      )
    ).toMatchObject({ accepted: true });
    (await schedules.facts(goal.id))!.commit();
    await call('goal.session.update', { goalId: goal.id, metrics: { a: 1, z: 0 } });
    expect((await call('goal.facts', { goalId: goal.id })).facts).toMatchObject({
      digest: first.facts.digest,
      summary: '',
    });
    await call('goal.session.update', { goalId: goal.id, progress: 20 });
    expect((await call('goal.facts', { goalId: goal.id })).facts.summary).toBe(
      '- Progress: 0\n+ Progress: 20'
    );
    db.close();
  });
});

describe('session-owned goals', () => {
  test('root Neo creates, reads and lists its own goal; a goal needs metrics or a done-test', async () => {
    const { db, call } = setup();
    expect(await call('goal.session.create', { title: 'Grow OAP' })).toEqual({
      accepted: false,
      reason: 'done_test_required: give the goal metrics or a written doneTest.',
    });
    const created = await call('goal.session.create', {
      title: 'Grow OAP',
      doneTest: 'Three outside projects run an OAP adapter',
      mandateRef: 'mandate.md#oap-adoption',
    });
    expect(created.goal).toMatchObject({
      ownerSessionId: 'neo:root',
      status: 'active',
      doneTest: 'Three outside projects run an OAP adapter',
      mandateRef: 'mandate.md#oap-adoption',
    });
    expect((await call('goal.session.get', { goalId: created.goal.id })).goal.title).toBe(
      'Grow OAP'
    );
    expect(
      (await call('goal.session.list', {})).goals.map((goal: { title: string }) => goal.title)
    ).toEqual(['Grow OAP']);
    expect(
      db
        .prepare('SELECT event_type, source, space_id FROM space_goal_events WHERE goal_id = ?')
        .all(created.goal.id)
    ).toEqual([]);
    db.close();
  });

  test('another session reaches the goal, and a human names the owner', async () => {
    const { db, call } = setup();
    const created = await call('goal.session.create', { title: 'Ship', metrics: { adopters: 0 } });
    const other: OperationCaller = { source: 'mcp', sessionId: 'neo:other', role: 'neo' };
    expect(await call('goal.session.get', { goalId: created.goal.id }, other)).toMatchObject({
      accepted: true,
      goal: { id: created.goal.id },
    });
    expect(await call('goal.session.list', { ownerSessionId: 'neo:root' }, other)).toMatchObject({
      accepted: true,
    });
    expect(await call('goal.session.list', {}, human)).toMatchObject({
      reason: expect.stringContaining('owner_unresolved'),
    });
    expect(
      (
        await call(
          'goal.session.get',
          { ownerSessionId: 'neo:root', goalId: created.goal.id },
          human
        )
      ).goal.id
    ).toBe(created.goal.id);
    expect(
      await call(
        'goal.session.create',
        { ownerSessionId: 'neo:typo', title: 'X', doneTest: 'Y' },
        human
      )
    ).toEqual({ accepted: false, reason: 'owner_unknown: no session neo:typo.' });
    db.close();
  });

  test('completing a goal records it, closes it from the default list, and keeps the done-test rule', async () => {
    const { db, call, audited } = setup();
    const created = await call('goal.session.create', { title: 'Ship', doneTest: 'Released' });
    expect(await call('goal.session.update', { goalId: created.goal.id })).toEqual({
      accepted: false,
      reason: 'nothing_to_update: name at least one field to change.',
    });
    expect(
      await call('goal.session.update', { goalId: created.goal.id, doneTest: null })
    ).toMatchObject({ reason: expect.stringContaining('done_test_required') });
    const updated = await call(
      'goal.session.update',
      { ownerSessionId: 'neo:root', goalId: created.goal.id, status: 'completed', progress: 100 },
      human
    );
    expect(updated.goal).toMatchObject({
      status: 'completed',
      progress: 100,
      completedAt: expect.any(Number),
    });
    expect((await call('goal.session.list', {})).goals).toEqual([]);
    expect(
      (await call('goal.session.update', { goalId: created.goal.id, status: 'active' })).goal
    ).toMatchObject({ status: 'active', completedAt: null });
    await call('goal.session.update', { goalId: created.goal.id, status: 'completed' });
    expect((await call('goal.session.list', { includeClosed: true })).goals).toHaveLength(1);
    expect(
      db
        .prepare(
          'SELECT event_type, source FROM space_goal_events WHERE goal_id = ? ORDER BY rowid'
        )
        .all(created.goal.id)
    ).toEqual([]);
    expect(audited).toEqual([
      'goal.session.create',
      'goal.session.update',
      'goal.session.update',
      'goal.session.update',
    ]);
    db.close();
  });

  test('Space goal reads never see a session goal', async () => {
    const { db, call } = setup();
    const created = await call('goal.session.create', { title: 'Ship', doneTest: 'Released' });
    const spaceGoals = new SpaceGoalRepository(db);
    expect(spaceGoals.getById(created.goal.id)).toBeNull();
    expect(spaceGoals.listAllActive()).toEqual([]);
    db.close();
  });

  test('any session owns goals and works on goals it does not own', async () => {
    const { db, call } = setup();
    const worker: OperationCaller = {
      source: 'mcp',
      sessionId: 'neo:other',
      role: 'workflow_worker',
    };
    const created = await call('goal.session.create', { title: 'Shared', doneTest: 'Done' });
    expect(
      (await call('goal.session.create', { title: 'Mine', doneTest: 'Done' }, worker)).goal
    ).toMatchObject({ ownerSessionId: 'neo:other' });
    expect(await call('goal.session.get', { goalId: created.goal.id }, worker)).toMatchObject({
      accepted: true,
      goal: { ownerSessionId: 'neo:root' },
    });
    expect(
      await call('goal.session.update', { goalId: created.goal.id, title: 'Shared 2' }, worker)
    ).toMatchObject({ accepted: true, goal: { title: 'Shared 2' } });
    expect(await call('goal.session.list', { ownerSessionId: 'neo:root' }, worker)).toMatchObject({
      accepted: true,
    });
    expect(
      await call(
        'goal.journal.append',
        { goalId: created.goal.id, done: 'helped', effect: 'goal progressed', worked: 'more' },
        worker
      )
    ).toMatchObject({ accepted: true });
    db.close();
  });
});

describe('a goal in its own session', () => {
  test('creating with ownSession starts a session that owns the goal, its wakes and its journal', async () => {
    const { db, call, scheduler, schedules, started } = setup();
    try {
      const created = await call('goal.session.create', {
        title: 'Market the guide',
        doneTest: 'Ten readers a week',
        ownSession: true,
      });
      expect(started).toEqual([{ parentSessionId: 'neo:root', title: 'Goal: Market the guide' }]);
      expect(created.goal.ownerSessionId).toBe('goal-session-1');
      expect(scheduler.repo.getBySource('goal', created.goal.id)?.target).toEqual({
        adapter: 'hyperneo',
        id: 'goal-session-1',
      });
      const message = schedules.message(created.goal.id, { summary: 'changed', nudge: false })!;
      expect(message.startsWith(GOAL_SESSION_CYCLE)).toBe(true);
      expect(message).not.toContain(NEO_GOAL_CYCLE);
      expect(message).not.toContain('new asks');

      const own: OperationCaller = {
        source: 'mcp',
        sessionId: 'goal-session-1',
        role: 'universal_read',
      };
      const goalId = created.goal.id;
      expect(
        await call(
          'goal.journal.append',
          { goalId, runId: 'run-1', done: 'Posted', effect: 'Two readers', worked: 'Posts' },
          own
        )
      ).toMatchObject({ accepted: true, entry: { sessionId: 'goal-session-1' } });
      expect(await call('goal.session.update', { goalId, progress: 20 }, own)).toMatchObject({
        accepted: true,
        goal: { progress: 20 },
      });
      expect(await call('goal.session.list', { ownerSessionId: 'neo:root' }, own)).toMatchObject({
        reason: expect.stringContaining('owner_denied'),
      });
      expect(
        (await call('goal.session.update', { goalId, status: 'completed' }, own)).goal.status
      ).toBe('completed');
      expect(scheduler.repo.getBySource('goal', goalId)).toBeNull();
    } finally {
      db.close();
    }
  });

  test("Neo's goal list includes goals that run in its own child sessions", async () => {
    const { db, call } = setup();
    try {
      const sessions = new SessionRepository(db);
      const record = (id: string, parentSessionId: string) =>
        sessions.createSession({
          id,
          title: id,
          workspacePath: '/tmp',
          createdAt: new Date(0).toISOString(),
          lastActiveAt: new Date(0).toISOString(),
          status: 'active',
          config: {},
          metadata: {},
          parentSessionId,
        } as never);
      await call('goal.session.create', { title: 'Plain', doneTest: 'Done' });
      await call('goal.session.create', { title: 'Own', doneTest: 'Done', ownSession: true });
      record('goal-session-1', 'neo:root');
      record('plain', 'neo:other');
      await call(
        'goal.session.create',
        { title: 'Elsewhere', doneTest: 'Done', ownerSessionId: 'plain' },
        human
      );
      const titles = async (ownerSessionId: string) =>
        (await call('goal.session.list', { ownerSessionId }, human)).goals.map(
          (goal: { title: string }) => goal.title
        );
      expect((await titles('neo:root')).sort()).toEqual(['Own', 'Plain']);
      expect(await titles('neo:other')).toEqual(['Elsewhere']);
    } finally {
      db.close();
    }
  });

  test('a child session cannot start another goal session under itself', async () => {
    const { db, call, scheduler, started } = setup();
    try {
      await call('goal.session.create', { title: 'First', doneTest: 'Done', ownSession: true });
      const child: OperationCaller = {
        source: 'mcp',
        sessionId: 'goal-session-1',
        role: 'universal_read',
      };
      const goalsBefore = db.prepare('SELECT COUNT(*) AS n FROM neo_goals').get();
      const schedulesBefore = scheduler.repo.list().length;
      expect(
        await call(
          'goal.session.create',
          { title: 'Nested', doneTest: 'Done', ownSession: true },
          child
        )
      ).toEqual({
        accepted: false,
        reason: 'parent_is_child: a goal session must start under a top-level session.',
      });
      expect(started).toHaveLength(1);
      expect(db.prepare('SELECT COUNT(*) AS n FROM neo_goals').get()).toEqual(goalsBefore);
      expect(scheduler.repo.list()).toHaveLength(schedulesBefore);
    } finally {
      db.close();
    }
  });

  test('an archived session cannot get a goal session under it', async () => {
    const { db, call, scheduler, started } = setup();
    try {
      expect(
        await call(
          'goal.session.create',
          { ownerSessionId: 'archived', title: 'Late', doneTest: 'Done', ownSession: true },
          human
        )
      ).toEqual({
        accepted: false,
        reason:
          'parent_unavailable: a goal session must start under an active session that may be cloned.',
      });
      expect(started).toEqual([]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM neo_goals').get()).toEqual({ n: 0 });
      expect(scheduler.repo.list()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('a goal that fails to save releases the session started for it', async () => {
    const { db, call, goals, scheduler, started, released } = setup();
    try {
      spyOn(goals, 'create').mockImplementation(() => {
        throw new Error('disk full');
      });
      await expect(
        call('goal.session.create', { title: 'Broken', doneTest: 'Done', ownSession: true })
      ).rejects.toThrow('disk full');
      expect(started).toHaveLength(1);
      expect(released).toEqual(['goal-session-1']);
      expect(scheduler.repo.list()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('the goal session finds its goal operations in operations.list', async () => {
    const { db, ops } = setup();
    try {
      const listed = listOperationSummaries(createOperationRegistry(ops), {
        source: 'mcp',
        sessionId: 'goal-session-1',
        role: 'universal_read',
      }).map(({ name }) => name);
      expect(listed).toEqual(
        expect.arrayContaining([
          'goal.session.get',
          'goal.facts',
          'goal.journal.list',
          'goal.journal.append',
          'goal.session.update',
        ])
      );
    } finally {
      db.close();
    }
  });

  test('a clone that runs no goal cannot start owning goals', async () => {
    const { db, call, sessions } = setup();
    try {
      sessions.push('goal-session-clone');
      const clone: OperationCaller = {
        source: 'mcp',
        sessionId: 'goal-session-clone',
        role: 'universal_read',
      };
      expect(
        await call('goal.session.create', { title: 'Mine', doneTest: 'Done' }, clone)
      ).toMatchObject({ reason: expect.stringContaining('owner_denied') });
      expect(db.prepare('SELECT COUNT(*) AS n FROM neo_goals').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  test('a top-level plain session cannot own goals itself', async () => {
    const { db, call } = setup();
    try {
      const plain: OperationCaller = { source: 'mcp', sessionId: 'plain', role: 'universal_read' };
      expect(
        await call('goal.session.create', { title: 'Mine', doneTest: 'Done' }, plain)
      ).toMatchObject({ reason: expect.stringContaining('owner_denied') });
      expect(await call('goal.session.list', {}, plain)).toMatchObject({
        reason: expect.stringContaining('owner_denied'),
      });
    } finally {
      db.close();
    }
  });

  test('a chat moved under a parent cannot report back, so it owns no goals itself', async () => {
    const { db, call, schedules } = setup();
    try {
      const moved: OperationCaller = { source: 'mcp', sessionId: 'moved', role: 'universal_read' };
      expect(
        await call('goal.session.create', { title: 'Mine', doneTest: 'Done' }, moved)
      ).toMatchObject({ reason: expect.stringContaining('owner_denied') });
      const named = await call(
        'goal.session.create',
        { ownerSessionId: 'moved', title: 'Named', doneTest: 'Done' },
        human
      );
      expect(
        schedules
          .message(named.goal.id, { summary: 'changed', nudge: false })!
          .startsWith(NEO_GOAL_CYCLE)
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  test('a goal a human gives to a parentless session keeps the Neo cycle', async () => {
    const { db, call, schedules } = setup();
    try {
      const created = await call(
        'goal.session.create',
        { ownerSessionId: 'plain', title: 'Plain', doneTest: 'Done' },
        human
      );
      expect(
        schedules
          .message(created.goal.id, { summary: 'changed', nudge: false })!
          .startsWith(NEO_GOAL_CYCLE)
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  test('Neo-owned goals keep the root Neo cycle', async () => {
    const { db, call, schedules, started } = setup();
    try {
      const created = await call('goal.session.create', { title: 'Ship', doneTest: 'Released' });
      expect(started).toEqual([]);
      expect(
        schedules
          .message(created.goal.id, { summary: 'changed', nudge: false })!
          .startsWith(NEO_GOAL_CYCLE)
      ).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('deleting the owner session', () => {
  test('removes its goals and their events, and leaves other sessions’ goals', async () => {
    const { db, call } = setup();
    db.exec('PRAGMA foreign_keys = ON');
    const mine = (await call('goal.session.create', { title: 'Mine', doneTest: 'Done' })).goal;
    const other: OperationCaller = { source: 'mcp', sessionId: 'neo:other', role: 'neo' };
    const kept = (await call('goal.session.create', { title: 'Kept', doneTest: 'Done' }, other))
      .goal;
    new SessionRepository(db).deleteSession('neo:root');
    expect(new SessionGoalRepository(db).get(mine.id)).toBeNull();
    expect(new SessionGoalRepository(db).get(kept.id)?.title).toBe('Kept');
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM space_goal_events WHERE goal_id = ?').get(mine.id)
    ).toEqual({ n: 0 });
    db.close();
  });
});

describe('goal journal', () => {
  test('concurrent writes to one review keep the first metric point', async () => {
    const { db, call, scheduler, goals } = setup();
    const goal = (
      await call('goal.session.create', {
        title: 'Grow',
        metric: { name: 'adopters', target: 10, direction: 'increase', baseline: 2 },
      })
    ).goal;
    const schedule = scheduler.repo.getBySource('goal_review', goal.id)!;
    scheduler.repo.recordRun({ ...schedule, nextRunAt: 1 }, 'fired', 'message-1', 1);
    const runId = `goal-review:${schedule.id}:1:none`;
    const snapshot = goals.metricSnapshot.bind(goals);
    let releaseSecond!: () => void;
    let secondStarted!: () => void;
    const paused = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const started = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    let calls = 0;
    spyOn(goals, 'metricSnapshot').mockImplementation(async (...args) => {
      calls++;
      if (calls === 2) {
        secondStarted();
        await paused;
      }
      return snapshot(...args);
    });
    const append = (value: number) =>
      call('goal.journal.append', {
        goalId: goal.id,
        runId,
        done: 'Reviewed',
        effect: 'yes',
        worked: 'Guide',
        metricPoint: { value, evidence: 'Synthetic count' },
      });
    const first = append(4);
    const second = append(8);
    await started;
    expect((await first).accepted).toBe(true);
    releaseSecond();
    expect(await second).toEqual({
      accepted: false,
      reason: 'metric_review_recorded: a measured review cannot be replaced.',
    });
    const entries = (await call('goal.journal.list', { goalId: goal.id })).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].metricPoint.value).toBe(4);
    db.close();
  });

  test('metric goals require an owner with review wakes', async () => {
    const { db, call } = setup();
    const input = {
      ownerSessionId: 'plain',
      title: 'Grow',
      metric: { name: 'adopters', target: 10, direction: 'increase', baseline: 2 },
    };
    expect(await call('goal.session.create', input)).toEqual({
      accepted: false,
      reason:
        'metric_review_unavailable: use a goal session or a Neo owner for a structured metric.',
    });
    expect(await call('goal.session.create', { ...input, ownSession: true })).toMatchObject({
      accepted: true,
    });
    db.close();
  });

  test('a metric review without a point tells the owner what is missing', async () => {
    const { db, call } = setup();
    const goal = (
      await call('goal.session.create', {
        title: 'Grow',
        metric: { name: 'adopters', target: 10, direction: 'increase', baseline: 2 },
      })
    ).goal;
    expect(
      await call('goal.journal.append', {
        goalId: goal.id,
        runId: 'goal-review:synthetic',
        done: 'Reviewed',
        effect: 'yes',
        worked: 'Guide',
      })
    ).toEqual({
      accepted: false,
      reason: 'metric_point_required: reviews of a metric goal must include metricPoint.',
    });
    db.close();
  });

  test('concurrent metric reviews do not lose the previous measurement', async () => {
    const { db, call, scheduler } = setup();
    const goal = (
      await call('goal.session.create', {
        title: 'Grow',
        metric: { name: 'adopters', target: 10, direction: 'increase', baseline: 2 },
      })
    ).goal;
    const schedule = scheduler.repo.getBySource('goal_review', goal.id)!;
    for (const dueAt of [1, 2])
      scheduler.repo.recordRun(
        { ...schedule, nextRunAt: dueAt },
        'fired',
        `message-${dueAt}`,
        dueAt
      );
    const append = (dueAt: number) =>
      call('goal.journal.append', {
        goalId: goal.id,
        runId: `goal-review:${schedule.id}:${dueAt}:none`,
        done: 'Reviewed',
        effect: 'yes',
        worked: 'Guide',
        metricPoint: { value: dueAt + 2, evidence: 'Synthetic count' },
      });
    const results = await Promise.all([append(1), append(2)]);
    expect(results.filter((result) => result.accepted)).toHaveLength(1);
    expect(results.find((result) => !result.accepted)?.reason).toContain('metric_review_stale');
    expect((await call('goal.journal.list', { goalId: goal.id })).entries).toHaveLength(1);
    db.close();
  });

  test('review metrics retain history and show progress without completing the goal', async () => {
    const { db, call, scheduler } = setup();
    const goal = (
      await call('goal.session.create', {
        title: 'Grow',
        metric: { name: 'adopters', target: 10, direction: 'increase', baseline: 2 },
      })
    ).goal;
    const append = (runId: string, value: number) =>
      call('goal.journal.append', {
        goalId: goal.id,
        runId,
        done: 'Reviewed adoption',
        effect: 'yes',
        worked: 'Guides',
        metricPoint: { value, evidence: 'Synthetic count' },
      });
    expect((await append('work:1', 4)).accepted).toBe(false);
    const schedule = scheduler.repo.getBySource('goal_review', goal.id)!;
    const run = (dueAt: number) => {
      scheduler.repo.recordRun(
        { ...schedule, nextRunAt: dueAt },
        'fired',
        `message-${dueAt}`,
        dueAt
      );
      return `goal-review:${schedule.id}:${dueAt}:none`;
    };
    const firstRun = run(1);
    const secondRun = run(2);
    expect((await append(firstRun, 4)).accepted).toBe(true);
    expect(await append(secondRun, 10)).toMatchObject({ accepted: true, metricReached: true });
    expect((await append(secondRun, 11)).accepted).toBe(false);
    expect(
      (await append(`goal-review:${schedule.id}:2:00000000-0000-0000-0000-000000000000`, 11))
        .accepted
    ).toBe(false);
    const entries = (await call('goal.journal.list', { goalId: goal.id })).entries;
    expect(entries).toHaveLength(2);
    expect(
      entries.map(
        (entry: { metricPoint: { value: number; evidence: string; time: number } }) =>
          entry.metricPoint
      )
    ).toEqual([
      expect.objectContaining({ value: 10, evidence: 'Synthetic count', time: expect.any(Number) }),
      expect.objectContaining({ value: 4, evidence: 'Synthetic count', time: expect.any(Number) }),
    ]);
    expect((await call('goal.facts', { goalId: goal.id })).facts.lines.join('\n')).toContain(
      'adopters: 10; target 10; change 6'
    );
    const read = (await call('goal.session.get', { goalId: goal.id })).goal;
    expect(read.status).toBe('active');
    expect(read.metric).toEqual({
      name: 'adopters',
      target: 10,
      direction: 'increase',
      baseline: 2,
    });
    expect(read.metrics).not.toHaveProperty('__goal_metric_v1');
    expect((await call('goal.session.list', {})).goals[0].metrics).not.toHaveProperty(
      '__goal_metric_v1'
    );
    db.close();
  });

  test('a retried run keeps its entry id, so a page cursor on it still works; an unknown cursor is refused', async () => {
    const { db, call } = setup();
    const goal = (await call('goal.session.create', { title: 'Grow', doneTest: 'Ten adopters' }))
      .goal;
    const append = (runId: string, effect: string) =>
      call('goal.journal.append', { goalId: goal.id, runId, done: runId, effect, worked: 'w' });
    await append('a', 'first');
    const b = (await append('b', 'first')).entry;
    const retried = (await append('b', 'second')).entry;
    expect(retried).toMatchObject({ id: b.id, effect: 'second' });
    expect(
      (await call('goal.journal.list', { goalId: goal.id, before: b.id })).entries.map(
        (entry: { runId: string }) => entry.runId
      )
    ).toEqual(['a']);
    expect(await call('goal.journal.list', { goalId: goal.id, before: 'missing' })).toEqual({
      accepted: false,
      reason: 'cursor_not_found: before names no entry of this goal; list again without it.',
    });
    db.close();
  });

  test('pages through entries written in the same millisecond without skipping any', async () => {
    const { db, call } = setup();
    const goal = (await call('goal.session.create', { title: 'Grow', doneTest: 'Ten adopters' }))
      .goal;
    for (const runId of ['a', 'b', 'c'])
      await call('goal.journal.append', {
        goalId: goal.id,
        runId,
        done: runId,
        effect: 'e',
        worked: 'w',
      });
    db.exec('UPDATE goal_journal SET created_at = 5');
    const seen: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < 4; page++) {
      const entries = (
        await call('goal.journal.list', {
          goalId: goal.id,
          limit: 1,
          ...(before ? { before } : {}),
        })
      ).entries as { id: string; runId: string }[];
      if (!entries.length) break;
      seen.push(entries[0].runId);
      before = entries[0].id;
    }
    expect(seen).toEqual(['c', 'b', 'a']);
    db.close();
  });

  test('a cycle appends one entry per run, newest first, and other sessions reach it', async () => {
    const { db, call, audited } = setup();
    const goal = (await call('goal.session.create', { title: 'Grow', doneTest: 'Ten adopters' }))
      .goal;
    const entry = {
      goalId: goal.id,
      done: 'Opened the adapter guide PR',
      effect: 'Two projects asked for the guide',
      evidence: [{ kind: 'pr', ref: 'https://github.com/lsm/oap/pull/9' }],
      worked: 'Answering adopters in their issues',
    };
    await call('goal.journal.append', { ...entry, runId: 'run-1' });
    await call('goal.journal.append', { ...entry, runId: 'run-1', effect: 'Three projects asked' });
    await call('goal.journal.append', { ...entry, runId: 'run-2', done: 'Published the guide' });
    const listed = await call('goal.journal.list', { goalId: goal.id });
    expect(
      listed.entries.map((item: { runId: string; done: string; effect: string }) => [
        item.runId,
        item.done,
        item.effect,
      ])
    ).toEqual([
      ['run-2', 'Published the guide', 'Two projects asked for the guide'],
      ['run-1', 'Opened the adapter guide PR', 'Three projects asked'],
    ]);
    expect(listed.entries[0]).toMatchObject({
      sessionId: 'neo:root',
      evidence: [{ kind: 'pr', ref: 'https://github.com/lsm/oap/pull/9' }],
      failed: null,
    });
    const other: OperationCaller = { source: 'mcp', sessionId: 'neo:other', role: 'neo' };
    expect(
      await call('goal.journal.append', { ...entry, runId: 'run-other' }, other)
    ).toMatchObject({ accepted: true });
    expect(
      (await call('goal.journal.list', { goalId: goal.id })).entries.map(
        (item: { runId: string }) => item.runId
      )
    ).toEqual(['run-other', 'run-2', 'run-1']);
    expect(audited.filter((name) => name === 'goal.journal.append')).toHaveLength(4);
    db.close();
  });
});
