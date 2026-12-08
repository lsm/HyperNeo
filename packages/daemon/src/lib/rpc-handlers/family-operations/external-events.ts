import { createSessionEventOperations } from '../../external-events/session-event-operations.ts';
import {
  sessionEventMessageUuid,
  sessionEventSubmission,
  sessionEventText,
} from '../../external-events/session-event-delivery.ts';
import { SessionExternalEventStore } from '../../external-events/session-external-event-store.ts';
import { MAILBOX_LANE } from '../../mailbox/enqueue.ts';
import type { MailboxHandoffOutcome } from '../../mailbox/handoff.ts';
import type { OperationDefinition } from '../../operations/registry.ts';
import { NeoWakeQueueRepository } from '../../../storage/repositories/neo-wake-queue-repository.ts';
import { SessionEventSubscriptionRepository } from '../../../storage/repositories/session-event-subscription-repository.ts';
import type { FamilyOperationContext } from './context.ts';

export function registerSessionEventOperations(
  context: Pick<FamilyOperationContext, 'deps' | 'sessionSpace'>
): OperationDefinition[] {
  if (context.sessionSpace) return [];
  const { db, jobQueue, watchSessionRepo } = context.deps;
  const raw = db.getDatabase();
  const held = new NeoWakeQueueRepository(raw);
  return createSessionEventOperations({
    subscriptions: new SessionEventSubscriptionRepository(db.getDatabase()),
    events: new SessionExternalEventStore(raw),
    getSession: (sessionId) => db.getSession(sessionId),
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
      db.getSDKMessageRepo().getDeliveryContent(sessionId, messageUuid)?.sendStatus ?? null,
    watchSessionRepo,
  });
}
