import type { SDKUserMessage } from '@hyperneo/shared/sdk';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import {
  ensureMemoryReview,
  memoryReviewSource,
} from '../../../../src/lib/neo/memory-review-source';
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
  const due = async () => {
    const row = scheduler.repo.getBySource('memory_review', neo)!;
    now = row.nextRunAt!;
    return fire(db.getJobQueueRepo().getJob(row.pendingJobId!)!);
  };
  return { raw, scheduler, asks, deps, due };
}

test('each memory review wake keeps the title it was delivered with', async () => {
  const { raw, scheduler, asks, due } = setup();
  const sdk = new SDKMessageRepository(raw);
  let sent = 0;
  const review = async () => {
    for (let i = 0; i < 20; i++) {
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
    expect(await due()).toEqual({ outcome: 'fired' });
    const messageId = scheduler.repo.getBySource('memory_review', neo)!.lastMessageId!;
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

  const first = await review();
  const second = await review();
  const wakes = new NeoConversationWakeRepository(raw);
  expect(wakes.get(conversation, first)?.title).toBe('Neo memory review after ask 0');
  expect(wakes.get(conversation, second)?.title).toBe('Neo memory review after ask 20');
  expect(scheduler.repo.getBySource('memory_review', neo)?.note).toBe(
    'Neo memory review after ask 40'
  );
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
