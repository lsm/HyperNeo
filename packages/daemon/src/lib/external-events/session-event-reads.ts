import {
  sessionEventMessageUuid,
  sessionEventSubmission,
  sessionEventText,
} from './session-event-delivery.ts';
import { SessionExternalEventStore } from './session-external-event-store.ts';
import { MAILBOX_LANE } from '../mailbox/enqueue.ts';
import type { MailboxHandoffOutcome } from '../mailbox/handoff.ts';
import { defineDbOp } from '../../storage/db-gateway/db-op.ts';
import { JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import { NeoWakeQueueRepository } from '../../storage/repositories/neo-wake-queue-repository.ts';
import { SDKMessageRepository } from '../../storage/repositories/sdk-message-repository.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import {
  readSessionDeliveries,
  readSessionEvent,
  type SessionEventStore,
} from './session-event-operations.ts';

function deliveryStore(raw: Database): SessionEventStore {
  const jobQueue = new JobQueueRepository(raw);
  const held = new NeoWakeQueueRepository(raw);
  const messages = new SDKMessageRepository(raw);
  return {
    events: new SessionExternalEventStore(raw),
    deliveryJob: (sessionId, event) => {
      const messageUuid = sessionEventMessageUuid(event.id, sessionId);
      const standalone = jobQueue.getLatestByPayload(MAILBOX_LANE, { messageUuid });
      if (standalone) return standalone;
      const pending = held.pendingDelivery(sessionId, messageUuid);
      if (pending) return pending;
      const { key, fingerprint } = sessionEventSubmission({
        sessionId,
        messageUuid,
        text: sessionEventText(event),
        mode: 'immediate',
      });
      const receipt = jobQueue.submissionReceipt<MailboxHandoffOutcome>(key, fingerprint);
      return receipt?.kind === 'enqueued'
        ? jobQueue.getLatestByPayload(MAILBOX_LANE, { id: receipt.id, 'to.sessionId': sessionId })
        : null;
    },
    sendStatus: (sessionId, messageUuid) =>
      messages.getDeliveryContent(sessionId, messageUuid)?.sendStatus ?? null,
  };
}

export const sessionDeliveryList = defineDbOp({
  name: 'session.events.deliveries',
  mode: 'read',
  run: (
    db: Database,
    { sessionId, input }: { sessionId: string; input: Parameters<typeof readSessionDeliveries>[1] }
  ) => readSessionDeliveries(sessionId, input, deliveryStore(db)),
});

export const sessionEventDetail = defineDbOp({
  name: 'session.events.detail',
  mode: 'read',
  run: (db: Database, args: { sessionId: string; eventId: string; isNeo: boolean }) =>
    readSessionEvent(args.sessionId, args, deliveryStore(db), args.isNeo),
});
