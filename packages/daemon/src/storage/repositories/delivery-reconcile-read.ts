import { defineDbOp } from '../db-gateway/db-op.ts';
import { JobQueueRepository } from './job-queue-repository.ts';
import {
  SDKMessageRepository,
  type SendStatus,
  type UserMessageId,
} from './sdk-message-repository.ts';

export type DeliveryReconcileRows = {
  active: string[];
  messages: UserMessageId[];
};

export const readDeliveryReconcile = defineDbOp<
  { sessionId: string; status: SendStatus },
  DeliveryReconcileRows
>({
  name: 'jobs.readDeliveryReconcile',
  mode: 'read',
  run(db, { sessionId, status }) {
    return {
      active: [...new JobQueueRepository(db).activeDeliveryMessageUuids(sessionId)],
      messages: new SDKMessageRepository(db).getUserMessageIdsByStatus(sessionId, status),
    };
  },
});
