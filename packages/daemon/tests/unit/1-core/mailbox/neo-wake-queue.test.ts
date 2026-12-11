import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createMailboxTestDb, type MailboxTestDb } from '../../../helpers/mailbox-test-db.ts';
import { NeoWakeQueueRepository } from '../../../../src/storage/repositories/neo-wake-queue-repository.ts';
import { createMailboxEntry, type MailboxMessage } from '../../../../src/lib/mailbox/entry.ts';
import { enqueueMailboxEntry } from '../../../../src/lib/mailbox/enqueue.ts';
import { createMailboxDeliveryHandler } from '../../../../src/lib/mailbox/delivery.ts';

describe('Neo queued worker reports', () => {
  let mailbox: MailboxTestDb;
  let queue: NeoWakeQueueRepository;
  const root = 'neo:root';
  beforeEach(() => {
    mailbox = createMailboxTestDb();
    mailbox.db
      .prepare("INSERT INTO neo_session_bindings(session_id, kind) VALUES (?, 'neo')")
      .run(root);
    queue = new NeoWakeQueueRepository(mailbox.db);
  });
  afterEach(() => mailbox.close());
  const entry = (text: string, kind?: MailboxMessage['workerReportKind']) =>
    createMailboxEntry({
      to: { kind: 'session', sessionId: root },
      origin: 'session:worker',
      messageUuid: text,
      message: {
        type: 'user',
        parent_tool_use_id: null,
        workerReportKind: kind,
        message: { content: text },
      },
    });
  const handler = (wake: boolean) =>
    createMailboxDeliveryHandler({
      jobQueue: mailbox.jobQueue,
      db: mailbox.db,
      sdkMessageRepo: mailbox.sdkMessageRepo,
      getSession: async () => ({}),
      isSessionArchived: () => false,
      prepareEntry: async (value) => queue.prepare(value, wake),
    });

  test('a blocked delivery stays direct and leaves ordinary progress for the round', async () => {
    enqueueMailboxEntry(mailbox.jobQueue, entry('Earlier worker progress'));
    enqueueMailboxEntry(mailbox.jobQueue, entry('Decision needed', 'blocked'));
    const [progress, report] = mailbox.jobQueue.dequeue('mailbox', 2);
    await handler(false)(progress);
    await handler(true)(report);
    expect(mailbox.sdkRows()).toHaveLength(1);
    expect(JSON.parse(mailbox.sdkRows()[0].sdk_message).message.content).toBe('Decision needed');
    expect(
      mailbox.jobQueue.getLatestByPayload('neo_notes', {
        messageUuid: 'Earlier worker progress',
      })?.status
    ).toBe('pending');
    await handler(true)(mailbox.jobQueue.getJob(report.id)!);
    expect(mailbox.sdkRows()).toHaveLength(1);
  });

  test('a queued retry cannot silently replace different content under the same message id', () => {
    const first = entry('first queued content');
    queue.hold(first);
    expect(() =>
      queue.hold({
        ...first,
        message: { ...first.message, message: { content: 'changed queued content' } },
      })
    ).toThrow('different content');
  });

  test('an already attached legacy batch keeps its complete delivery on replay', async () => {
    const legacy = entry('legacy event', 'blocked');
    legacy.message.neoBatchContent = [
      { type: 'text', text: 'legacy worker note' },
      { type: 'text', text: 'legacy event' },
    ];
    enqueueMailboxEntry(mailbox.jobQueue, Object.assign(legacy, { neoBatchAttached: true }));
    const [job] = mailbox.jobQueue.dequeue('mailbox');
    await handler(true)(job);
    await handler(true)(mailbox.jobQueue.getJob(job.id)!);
    expect(mailbox.sdkRows()).toHaveLength(1);
    expect(mailbox.sdkMessageRepo.getDeliveryContent(root, 'legacy event')!.content).toEqual(
      legacy.message.neoBatchContent
    );
    expect(
      mailbox.jobQueue.listActiveByPayload('message_delivery', { sessionId: root })
    ).toHaveLength(1);
  });

  test('a newer report replaces the waiting one, but not one a helper was given', () => {
    const hold = (text: string, since: number, handed?: number) =>
      queue.holdOnce(entry(text), 'turn.report:release', {
        kind: 'turn.report',
        subject: { type: 'todo', id: 'release' },
        since,
        level: 2,
        latestOnly: true,
        handed,
      });
    const waiting = () =>
      mailbox.jobQueue
        .listActiveByPayload('neo_notes', { 'to.sessionId': root }, ['pending'])
        .map(({ payload }) => payload.messageUuid)
        .sort();
    hold('first', 1);
    hold('second', 2);
    expect(waiting()).toEqual(['second']);
    hold('third, given to a helper', 3, 1);
    hold('fourth', 4);
    expect(waiting()).toEqual(['fourth', 'third, given to a helper']);
    hold('fifth', 5);
    expect(waiting()).toEqual(['fifth', 'third, given to a helper']);
  });

  test('session cancellation includes parked notes', () => {
    queue.hold(entry('cancelled report'));
    const cancelled = mailbox.jobQueue.cancelMailboxForSession(root);
    expect(cancelled.map((row) => JSON.parse(row.payload).messageUuid)).toEqual([
      'cancelled report',
    ]);
    expect(mailbox.jobQueue.listActiveByPayload('neo_notes', { 'to.sessionId': root })).toEqual([]);
  });
});
