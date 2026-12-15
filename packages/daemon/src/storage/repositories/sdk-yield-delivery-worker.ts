import { defineDbOp, type ChangeRecorder } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { SDKMessageRepository } from './sdk-message-repository.ts';
import { JobQueueRepository } from './job-queue-repository.ts';
import { sdkMessageChanges } from './sdk-message-writes.ts';

export const sdkYieldDelivery = defineDbOp({
  name: 'sdk_messages.yieldDelivery',
  mode: 'write',
  run: (
    db: Database,
    args: {
      sessionId: string;
      uuid: string;
      dbId: string;
      status: 'enqueued' | 'submitted' | 'deferred';
      consumedAt: number;
      oxapAccepted: boolean;
    },
    changes: ChangeRecorder
  ): 'cancelled' | 'owned' | 'consumed' => {
    const { sessionId, uuid, dbId, status, consumedAt, oxapAccepted } = args;
    const current = db
      .prepare(`SELECT 1 FROM sdk_messages WHERE id=? AND session_id=?
      AND sdk_uuid=? AND send_status=?`)
      .get(dbId, sessionId, uuid, status);
    if (!current) return 'cancelled';
    if (
      status !== 'deferred' &&
      !oxapAccepted &&
      new JobQueueRepository(db).hasActiveDeliveryJob(sessionId, uuid)
    )
      return 'owned';
    const sdkMessageRepo = new SDKMessageRepository(db, sdkMessageChanges(db, changes, true));
    sdkMessageRepo.updateMessageStatus([dbId], 'consumed');
    if (!oxapAccepted || status === 'deferred')
      sdkMessageRepo.updateMessageTimestamp(dbId, consumedAt);
    changes.notifyChange('sdk_messages', { sessionId });
    return 'consumed';
  },
});
