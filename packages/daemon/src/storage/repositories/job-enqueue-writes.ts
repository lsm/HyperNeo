import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import { withBusyRetry } from '../busy-retry.ts';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import { type EnqueueUniquePendingParams, JobQueueRepository } from './job-queue-repository.ts';

class JobEnqueueRepository extends JobQueueRepository {
  enqueueOrAdvancePending(
    params: Omit<EnqueueUniquePendingParams, 'activeStatuses'> & { runAt: number }
  ): void {
    withBusyRetry(() =>
      this.db.transaction(() => {
        const [pending] = this.listActiveByPayload(params.queue, params.matchPayload, ['pending']);
        if (pending) this.reschedulePending(pending.id, Math.min(pending.runAt, params.runAt));
        else this.enqueueUniquePending({ ...params, activeStatuses: ['pending'] });
      }, 'immediate')()
    );
  }
}

export const jobEnqueueWrites = defineRepositoryOp('jobs.enqueue', 'write', JobEnqueueRepository, [
  'enqueueUniquePending',
  'enqueueOrAdvancePending',
]);

export function scheduleUniqueJob(queue: JobQueueRepository, name: string, runAt: number) {
  return gatewayFor(queue.db).call(jobEnqueueWrites, 'enqueueUniquePending', {
    queue: name,
    payload: {},
    matchPayload: {},
    activeStatuses: ['pending'],
    runAt,
  });
}
