import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import { SDKMessageRepository } from './sdk-message-repository.ts';

class PersistedAckReader extends SDKMessageRepository {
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
  ['rows'] as const
);
