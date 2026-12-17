import { readMessageEvidence } from '../../lib/messaging/message-status.ts';
import { MESSAGE_DELIVERY } from '../../lib/job-queue-constants.ts';
import { MAILBOX_LANE } from '../../lib/mailbox/enqueue.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { JobQueueRepository } from './job-queue-repository.ts';
import { SDKMessageRepository, type SendStatus } from './sdk-message-repository.ts';

export const messageStatusRead = defineDbOp({
  name: 'message.statusEvidence',
  mode: 'read',
  run(db: Database, { sessionId, messageId }: { sessionId: string; messageId: string }) {
    const queue = new JobQueueRepository(db);
    const target = { 'to.sessionId': sessionId, messageUuid: messageId };
    const note = queue.getLatestByPayload('neo_notes', target);
    const batch = note?.payload.neoBatchUuid;
    const id = batch ? String(batch) : messageId;
    const row =
      note && !batch ? null : new SDKMessageRepository(db).getDeliveryContent(sessionId, id);
    const sendStatus: SendStatus | null = row?.sendStatus ?? (note ? 'enqueued' : null);
    const admission = queue.getLatestByPayload(MAILBOX_LANE, target);
    return readMessageEvidence(
      sendStatus,
      admission,
      () =>
        queue.getLatestByPayload(MESSAGE_DELIVERY, { sessionId, messageUuid: messageId })?.error ??
        null
    );
  },
});
