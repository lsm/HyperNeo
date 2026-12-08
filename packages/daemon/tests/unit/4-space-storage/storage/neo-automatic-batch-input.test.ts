import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createTestDb, createTestSession } from '../../../helpers/database';
import { createMailboxEntry } from '../../../../src/lib/mailbox/entry';
import { boundDeliveryContent } from '../../../../src/lib/handoffs/bound-delivery';
import { NeoWakeQueueRepository } from '../../../../src/storage/repositories/neo-wake-queue-repository';
import { NeoSessionMessageRepository } from '../../../../src/storage/repositories/neo-session-message-repository';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository';

const root = 'neo:10000000-0000-4000-8000-000000008762';
let db: Awaited<ReturnType<typeof createTestDb>>;
let queue: NeoWakeQueueRepository;
beforeEach(async () => {
  db = await createTestDb();
  await db.createSession(createTestSession(root));
  new NeoRepository(db.getDatabase()).reserveBinding({
    sessionId: root,
    kind: 'neo',
    projectId: null,
  });
  queue = new NeoWakeQueueRepository(db.getDatabase());
});
afterEach(() => db.close());
const options = () => ({
  sdkMessageRepo: db.getSDKMessageRepo(),
  jobQueue: db.getJobQueueRepo(),
  hold: 'immediate' as const,
});
const note = (text: string) =>
  createMailboxEntry({
    to: { kind: 'session', sessionId: root },
    origin: 'session:synthetic-worker',
    messageUuid: crypto.randomUUID(),
    message: { type: 'user', parent_tool_use_id: null, message: { content: text } },
  });

test('the fifteen-minute fallback delivers one visible batch without a placeholder turn', async () => {
  queue.hold(note('Timer worker note A'));
  queue.hold(note('Timer worker note B'));
  const oldest = db
    .getJobQueueRepo()
    .listActiveByPayload('neo_notes', { 'to.sessionId': root })[0].createdAt;
  queue.flushDue(oldest + 15 * 60_000 - 1, options());
  expect(
    db.getJobQueueRepo().listActiveByPayload('message_delivery', { sessionId: root })
  ).toHaveLength(0);
  new NeoWakeQueueRepository(db.getDatabase()).flushDue(oldest + 15 * 60_000, options());
  const jobs = db.getJobQueueRepo().listActiveByPayload('message_delivery', { sessionId: root });
  expect(jobs).toHaveLength(1);
  const batch = db
    .getSDKMessageRepo()
    .getDeliveryContent(root, String(jobs[0].payload.messageUuid))!;
  expect(JSON.stringify(batch.content)).toContain('System-forwarded worker messages');
  expect(JSON.stringify(batch.content)).toContain('Timer worker note A');
  expect(JSON.stringify(batch.content)).toContain('Timer worker note B');
  expect(batch.shouldQuery).toBeUndefined();
  await boundDeliveryContent(db.getDatabase(), jobs[0], batch);
  expect(
    new NeoSessionMessageRepository(db.getDatabase()).get(
      root.slice(4),
      String(jobs[0].payload.messageUuid)
    )
  ).not.toBeNull();
  queue.flushDue(oldest + 30 * 60_000, options());
  expect(
    db.getJobQueueRepo().listActiveByPayload('message_delivery', { sessionId: root })
  ).toHaveLength(1);
  expect(
    db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': root })
  ).toHaveLength(0);
});
