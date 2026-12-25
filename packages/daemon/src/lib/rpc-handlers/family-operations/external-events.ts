import { createSessionEventOperations } from '../../external-events/session-event-operations.ts';
import {
  sessionDeliveryList,
  sessionEventDetail,
} from '../../external-events/session-event-reads.ts';
import { gatewayFor } from '../../../storage/db-gateway/db-gateway.ts';
import type { OperationDefinition } from '../../operations/registry.ts';
import { SessionEventSubscriptionRepository } from '../../../storage/repositories/session-event-subscription-repository.ts';
import type { FamilyOperationContext } from './context.ts';

export function registerSessionEventOperations(
  context: Pick<FamilyOperationContext, 'deps'>
): OperationDefinition[] {
  if (context.deps.extensions.sessions.ownsSessionEvents) return [];
  const { db, watchSessionRepo } = context.deps;
  const raw = db.getDatabase();
  const gateway = gatewayFor(raw);
  return createSessionEventOperations({
    subscriptions: new SessionEventSubscriptionRepository(raw),
    getSession: (sessionId) => db.getSession(sessionId),
    listDeliveries: (sessionId, input) => gateway.run(sessionDeliveryList, { sessionId, input }),
    getEvent: (sessionId, eventId, isNeo) =>
      gateway.run(sessionEventDetail, { sessionId, eventId, isNeo }),
    watchSessionRepo,
  });
}
