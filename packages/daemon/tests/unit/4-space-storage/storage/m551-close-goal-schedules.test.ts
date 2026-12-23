import { describe, expect, test } from 'bun:test';
import { createSessionScheduleFire } from '../../../../src/lib/scheduler/session-schedule-fire.ts';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { SessionScheduleRunWriter } from '../../../../src/storage/repositories/session-schedule-run-write.ts';
import { runMigration551 } from '../../../../src/storage/schema/m551-close-goal-schedules.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

describe('migration 551: goal schedules close without losing rows', () => {
  test('active and paused goal and review schedules end as done, keep their rows and jobs, and no longer fire', async () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      const jobs = new JobQueueRepository(db);
      const scheduler = new SessionScheduler(db, jobs);
      const create = (sourceKind: string, sourceId: string) =>
        scheduler.create({
          target: { adapter: 'hyperneo', id: 'neo:root' },
          sourceKind,
          sourceId,
          note: 'Wake',
          cadence: { kind: 'every', everyMs: 60_000 },
          nudgeEvery: 4,
          createdBySession: null,
        });
      scheduler.registerSource({
        kind: 'goal_review',
        facts: async () => ({ digest: 'x', summary: '' }),
        message: () => 'Review',
      });
      const work = create('goal', 'g1');
      const review = create('goal_review', 'g1');
      const paused = new SessionScheduleRunWriter(db).pause(create('goal', 'g2'))!;
      const reminder = create('reminder', 'r1');
      const rows = () =>
        db
          .prepare(
            'SELECT id, source_kind AS kind, status, pending_job_id AS pending, next_run_at AS next FROM session_schedules ORDER BY source_kind, source_id'
          )
          .all() as { id: string; kind: string; status: string; pending: string | null }[];
      const jobCount = () =>
        (db.prepare('SELECT COUNT(*) AS n FROM job_queue').get() as { n: number }).n;
      const before = jobCount();

      runMigration551(db);
      runMigration551(db);

      const after = Object.fromEntries(rows().map((row) => [row.id, row]));
      expect(after[work.id]).toMatchObject({ status: 'done', pending: null, next: null });
      expect(after[review.id]).toMatchObject({ status: 'done', pending: null, next: null });
      expect(after[paused.id]).toMatchObject({ status: 'done', pending: null, next: null });
      expect(after[reminder.id]).toMatchObject({
        status: 'active',
        pending: reminder.pendingJobId,
      });
      expect(rows()).toHaveLength(4);
      expect(jobCount()).toBe(before);
      const fire = createSessionScheduleFire({
        scheduler,
        status: async () => 'done',
        deliver: async () => {
          throw new Error('a closed goal schedule delivered');
        },
      });
      expect(await fire(jobs.getJob(work.pendingJobId!)!)).toMatchObject({
        outcome: 'superseded',
      });
      await scheduler.refreshProgress();
    } finally {
      db.close();
    }
  });
});
