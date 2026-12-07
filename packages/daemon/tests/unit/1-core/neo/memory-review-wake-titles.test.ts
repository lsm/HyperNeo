import type { SDKUserMessage } from '@hyperneo/shared/sdk';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import {
  createMemoryReviewDoneOperation,
  ensureMemoryReview,
  memoryReviewSource,
} from '../../../../src/lib/neo/memory-review-source';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import { createOperationRegistry } from '../../../../src/lib/operations/registry';
import { createScheduleDelivery } from '../../../../src/lib/scheduler/session-schedule-delivery';
import { createSessionScheduleFire } from '../../../../src/lib/scheduler/session-schedule-fire';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules';
import { NeoConversationAskRepository } from '../../../../src/storage/repositories/neo-conversation-ask-repository';
import { NeoConversationWakeRepository } from '../../../../src/storage/repositories/neo-conversation-wake-repository';
import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository';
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
  const asks = new NeoConversationAskRepository(raw);
  const deps = {
    scheduler,
    asks,
    conversationId: () => conversation,
    memories: async () => [],
    rules: () => [],
    defaultSessionId: () => neo,
    isClosed: (id: string) => db.getSession(id)?.status === 'archived',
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
  return { raw, scheduler, asks, deps, due, row };
}

test('each memory review wake keeps the title it was delivered with', async () => {
  const { raw, asks, deps, due, row } = setup();
  const registry = createOperationRegistry([createMemoryReviewDoneOperation(deps)]);
  const done = (role: 'neo' | 'direct_task_worker' = 'neo') =>
    invokeOperation(registry, 'memory.review.done', {}, { source: 'mcp', role, sessionId: neo });
  const sdk = new SDKMessageRepository(raw);
  let sent = 0;
  const append = () => {
    for (let i = 0; i < 5; i++) {
      const requestId = crypto.randomUUID();
      expect(
        asks.append({
          conversationId: conversation,
          requestId,
          askOrigin: { sessionId: neo, messageId: requestId },
          content: `Ask ${++sent}`,
        }).accepted
      ).toBe(true);
    }
  };
  const review = async (at: number) => {
    expect(await due(at)).toEqual({ outcome: 'fired' });
    const messageId = row().lastMessageId!;
    sdk.saveUserMessage(
      neo,
      {
        type: 'user',
        uuid: messageId as SDKUserMessage['uuid'],
        session_id: neo,
        parent_tool_use_id: null,
        message: { role: 'user', content: 'Memory review' },
      } satisfies SDKUserMessage,
      'enqueued',
      'system'
    );
    sdk.markDeliveryConsumedByUuids(neo, [messageId]);
    return messageId;
  };

  append();
  const firstAt = Date.parse('2026-12-02T08:00:00Z');
  const first = await review(firstAt);
  expect(JSON.parse(row().note!)).toEqual({
    lastRunAt: null,
    lastAskSequence: 0,
    lastTryOn: '2026-12-02',
    pending: { lastRunAt: firstAt, lastAskSequence: 5 },
  });
  expect(await done('direct_task_worker')).toMatchObject({
    kind: 'completed',
    value: { accepted: false, reason: 'memory_not_authorized' },
  });
  expect(JSON.parse(row().note!).lastAskSequence).toBe(0);
  expect(await done()).toEqual({ kind: 'completed', value: { accepted: true } });
  expect(JSON.parse(row().note!)).toEqual({
    lastRunAt: firstAt,
    lastAskSequence: 5,
    lastTryOn: '2026-12-02',
    pending: null,
  });
  expect(await done()).toEqual({
    kind: 'completed',
    value: { accepted: false, reason: 'no_pending_review' },
  });

  append();
  expect(await due(firstAt + 15 * 60_000)).toEqual({ outcome: 'skipped_not_due' });
  const second = await review(Date.parse('2026-12-03T08:00:00Z'));
  const wakes = new NeoConversationWakeRepository(raw);
  expect(wakes.get(conversation, first)?.title).toBe('Neo memory review after ask 0');
  expect(wakes.get(conversation, second)?.title).toBe('Neo memory review after ask 5');
  expect(JSON.parse(row().note!)).toMatchObject({
    lastAskSequence: 5,
    pending: { lastAskSequence: 10 },
  });
});

test('the review schedule comes back with its cursor after root Neo is archived and reopened', async () => {
  const { scheduler, deps, due } = setup();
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
