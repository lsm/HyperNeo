import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { SESSION_SCHEDULE_FIRE } from '../../../../src/lib/job-queue-constants';
import { createSessionScheduleFire } from '../../../../src/lib/scheduler/session-schedule-fire';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { reserveNeoConversation } from '../../../../src/storage/repositories/neo-conversation-reservation';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';

describe('createSessionScheduleFire journal check', () => {
  let db: Database;
  let jobs: JobQueueRepository;
  let scheduler: SessionScheduler;
  let goals: SessionGoalRepository;
  const owner = 'neo:root';
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    reserveNeoConversation(db, 'root', Date.now());
    jobs = new JobQueueRepository(db);
    scheduler = new SessionScheduler(db, jobs);
    goals = new SessionGoalRepository(db);
  });
  afterEach(() => db.close());

  function plan(goalId: string, sourceId = JSON.stringify([goalId, crypto.randomUUID()])) {
    return scheduler.create(
      {
        sourceKind: 'goal_journal_check',
        sourceId,
        target: { adapter: 'hyperneo', id: owner },
        createdBySession: owner,
        cadence: { kind: 'every', everyMs: 60000 },
        note: 'Check updates',
        nudgeEvery: 1,
      },
      Date.now() - 61000
    );
  }
  async function run() {
    const [job] = jobs.dequeue(SESSION_SCHEDULE_FIRE);
    const unexpected = async (): Promise<never> => {
      throw new Error('unexpected worker call');
    };
    const fire = createSessionScheduleFire({ scheduler, status: unexpected, deliver: unexpected });
    const result = await fire(job);
    expect(await fire(job)).toEqual({ outcome: 'superseded' });
    return result.outcome;
  }
  test('keeps the successful cursor across a read error and recovers without a worker', async () => {
    const goal = goals.create(owner, { title: 'Report' }, 1);
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      const { id } = plan(goal.id);
      expect(await run()).toBe('checked');
      const first = scheduler.repo.get(id)!.factsDigest;
      expect(first).toBeTruthy();
      clock.mockReturnValue(now + 60000);
      expect(await run()).toBe('unchanged');
      db.run(
        "INSERT INTO goal_journal (id,goal_id,done,effect,worked,evidence,created_at) VALUES ('entry',?,'Published','Ready','Yes','bad',1)",
        goal.id
      );
      clock.mockReturnValue(now + 120000);
      expect(await run()).toBe('check_failed');
      expect(scheduler.repo.get(id)?.factsDigest).toBe(first);
      db.exec("UPDATE goal_journal SET evidence='[]' WHERE id='entry'");
      clock.mockReturnValue(now + 180000);
      expect(await run()).toBe('changed');
      expect(scheduler.repo.get(id)?.factsDigest).not.toBe(first);
      expect(scheduler.repo.listRuns(id, 10).map((r) => r.outcome)).toEqual([
        'changed',
        'check_failed',
        'unchanged',
        'checked',
      ]);
      expect(scheduler.repo.list(undefined, { owner })).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });
  test('coalesces downtime into one journal sample and counts the skipped slots', async () => {
    const clock = spyOn(Date, 'now').mockReturnValue(1000000);
    try {
      const row = plan(goals.create(owner, { title: 'Report' }, 1).id);
      expect(jobs.deleteJob(row.pendingJobId!)).toBe(true);
      clock.mockReturnValue(1180000);
      const restarted = new SessionScheduler(db, jobs);
      expect(restarted.recover()).toBe(1);
      expect(restarted.repo.get(row.id)?.nextRunAt).toBe(row.nextRunAt);
      scheduler = restarted;
      expect(await run()).toBe('checked');
      expect(scheduler.repo.listRuns(row.id, 5)).toMatchObject([
        { periodAt: 1179000, missed: { count: 3, atLeast: false } },
      ]);
      expect(scheduler.repo.get(row.id)?.nextRunAt).toBe(1239000);
    } finally {
      clock.mockRestore();
    }
  });
  test('refuses a journal belonging to another conversation', async () => {
    const { id } = plan(goals.create('neo:other', { title: 'Private' }, 1).id);
    expect(await run()).toBe('source_gone');
    expect(scheduler.repo.get(id)).toMatchObject({ status: 'done', factsDigest: null });
  });
  test('does not read a journal after its owning conversation changes', async () => {
    const { id } = plan(goals.create(owner, { title: 'Report' }, 1).id);
    db.exec('DELETE FROM neo_conversation');
    reserveNeoConversation(db, 'other', Date.now());
    expect(await run()).toBe('target_gone');
    expect(scheduler.repo.get(id)?.status).toBe('done');
  });
  test('malformed check input cannot select another operation', async () => {
    plan('', JSON.stringify({ name: 'goal.session.update' }));
    expect(await run()).toBe('source_gone');
  });
});
