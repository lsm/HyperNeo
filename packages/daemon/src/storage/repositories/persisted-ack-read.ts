import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { JobQueueRepository } from './job-queue-repository.ts';
import { SDKMessageRepository } from './sdk-message-repository.ts';

class PersistedAckReader extends SDKMessageRepository {
  constructor(private readonly connection: Database) {
    super(connection);
  }

  delivery(sessionId: string, uuid: string, oxapAccepted: boolean) {
    const enqueuedMessage =
      this.getMessageByStatusAndUuid(sessionId, 'enqueued', uuid) ??
      this.getMessageByStatusAndUuid(sessionId, 'submitted', uuid);
    return {
      enqueuedMessage,
      deferredMessage: enqueuedMessage
        ? null
        : this.getMessageByStatusAndUuid(sessionId, 'deferred', uuid),
      owned:
        !!enqueuedMessage &&
        !oxapAccepted &&
        new JobQueueRepository(this.connection).hasActiveDeliveryJob(sessionId, uuid),
    };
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
