import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import {
  ensureMemoryReview,
  memoryReviewSource,
} from '../../../../src/lib/neo/memory-review-source';
import { createOperationRegistry } from '../../../../src/lib/operations/registry';
import { createScheduleDelivery } from '../../../../src/lib/scheduler/session-schedule-delivery';
import { createSessionScheduleFire } from '../../../../src/lib/scheduler/session-schedule-fire';
import type { SessionManager } from '../../../../src/lib/session/session-manager';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules';
import { createTestDb, createTestSession } from '../../../helpers/database';

const conversation = crypto.randomUUID();
const neo = `neo:${conversation}`;
let db: Awaited<ReturnType<typeof createTestDb>>;
let clock: ReturnType<typeof spyOn>;
let now = Date.now();

beforeEach(async () => {
  now = Date.parse('2026-12-02T07:45:00Z');
  db = await createTestDb();
  await db.createSession(createTestSession(neo));
  clock = spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  clock.mockRestore();
  db.close();
});

function setup() {
  const raw = db.getDatabase();
  const scheduler = new SessionScheduler(raw, db.getJobQueueRepo());
  const deps = {
    scheduler,
    db,
    sessions: {} as SessionManager,
    memories: async () => [],
    rules: () => [],
    notify: () => {},
  };
  scheduler.registerSource(memoryReviewSource(deps));
  ensureMemoryReview(deps, neo, now);
  const delivery = createScheduleDelivery(db, () => createOperationRegistry([]));
  const fire = createSessionScheduleFire({
    scheduler,
    status: delivery.status,
    deliver: delivery.deliver,
  });
  const row = () => scheduler.repo.getBySource('memory_review', neo)!;
  const due = async (at = row().nextRunAt!) => {
    now = at;
    return fire(db.getJobQueueRepo().getJob(row().pendingJobId!)!);
  };
  return { scheduler, deps, due };
}

test('the review schedule keeps its note after root Neo is archived and reopened', async () => {
  const { scheduler, deps, due } = setup();
  const initial = scheduler.repo.getBySource('memory_review', neo)!;
  expect(scheduler.repo.replaceNote(initial.id, initial.note, '{"completedOn":"2026-12-02"}')).toBe(
    true
  );
  const before = scheduler.repo.getBySource('memory_review', neo)!;
  await db.updateSession(neo, { status: 'archived' });
  expect(await due()).toEqual({ outcome: 'target_gone' });
  expect(scheduler.repo.getBySource('memory_review', neo)?.status).toBe('done');
  ensureMemoryReview(deps, neo, now);
  expect(scheduler.repo.getBySource('memory_review', neo)?.status).toBe('done');
  await db.updateSession(neo, { status: 'active' });
  ensureMemoryReview(deps, neo, now);
  const after = scheduler.repo.getBySource('memory_review', neo)!;
  expect(after).toMatchObject({ status: 'active', note: before.note });
  expect(after.pendingJobId).not.toBeNull();
  expect(await due()).toEqual({ outcome: 'skipped_not_due' });
});
