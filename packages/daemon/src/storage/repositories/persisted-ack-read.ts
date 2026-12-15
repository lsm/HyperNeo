import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import { SDKMessageRepository } from './sdk-message-repository.ts';

class PersistedAckReader extends SDKMessageRepository {
  delivery(sessionId: string, uuid: string) {
    for (const status of ['enqueued', 'submitted', 'deferred'] as const) {
      const message = this.getMessageByStatusAndUuid(sessionId, status, uuid);
      if (message) return { message, status };
    }
    return null;
  }

  rows(sessionId: string, uuid: string) {
    return {
      enqueued: this.getMessageByStatusAndUuid(sessionId, 'enqueued', uuid),
      deferred: this.getMessageByStatusAndUuid(sessionId, 'deferred', uuid),
      submitted: this.getMessageByStatusAndUuid(sessionId, 'submitted', uuid),
      consumed: this.getMessageByStatusAndUuid(sessionId, 'consumed', uuid),
    };
  }
}

export type PersistedAckRows = ReturnType<PersistedAckReader['rows']>;

export const persistedAckReads = defineRepositoryOp(
  'sdk.message.persistedAck.read',
  'read',
  PersistedAckReader,
  ['rows', 'delivery'] as const
);
