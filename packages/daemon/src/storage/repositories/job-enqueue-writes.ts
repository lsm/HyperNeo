import superpipe, { type PipelineAPI } from 'superpipe';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import { withBusyRetry } from '../busy-retry.ts';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import { type EnqueueUniquePendingParams, JobQueueRepository } from './job-queue-repository.ts';

const enqueueSingletonOnStartup = (
  superpipe({})('jobs.enqueue-singleton-on-startup') as PipelineAPI
)
  .input(['repository', 'queue', 'runAt'])
  .pipe(
    (repository: JobQueueRepository, queue: string, runAt: number) =>
      withBusyRetry(() =>
        repository.db.transaction(() => {
          const interrupted = repository.db
            .prepare(
              `UPDATE job_queue
                SET status = 'dead', error = 'Interrupted by daemon restart',
                    completed_at = ?, heartbeat_at = NULL
              WHERE queue = ? AND status = 'processing'`
            )
            .run(runAt, queue).changes;
          const [pending] = repository.listJobs({ queue, status: 'pending', limit: 1 });
          if (!pending) repository.enqueue({ queue, payload: {}, runAt });
          else if (interrupted > 0 && pending.runAt > runAt)
            repository.reschedulePending(pending.id, runAt);
        }, 'immediate')()
      ),
    ['repository', 'queue', 'runAt']
  )
  .end() as (repository: JobQueueRepository, queue: string, runAt: number) => void;

class JobEnqueueRepository extends JobQueueRepository {
  enqueueSingletonOnStartup(queue: string, runAt: number): void {
    enqueueSingletonOnStartup(this, queue, runAt);
  }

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
  'enqueueSingletonOnStartup',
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
