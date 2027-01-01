import { jobEnqueueWrites } from '../../storage/repositories/job-enqueue-writes.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import type { NeoService } from './service.ts';

export const NEO_PACK_SWEEP = 'neo.pack.sweep';
export const NEO_PACK_SWEEP_MS = 5 * 60_000;

export async function schedulePackSweep(
  queue: JobQueueRepository,
  delay = NEO_PACK_SWEEP_MS
): Promise<void> {
  await gatewayFor(queue.db).call(jobEnqueueWrites, 'enqueueUniquePending', {
    queue: NEO_PACK_SWEEP,
    payload: { scope: 'neo' },
    matchPayload: { scope: 'neo' },
    activeStatuses: ['pending'],
    runAt: Date.now() + delay,
  });
}

export const sweepNeoPacks = (superpipe({})('neo-pack-sweep') as PipelineAPI)
  .input(['queue', 'service'])
  .pipe(
    async (queue: JobQueueRepository, service: NeoService) => {
      try {
        await gatewayFor(queue.db).withBackgroundReads(() => service.sweepPacks());
      } finally {
        await schedulePackSweep(queue);
      }
      return { swept: true };
    },
    ['queue', 'service'],
    'result'
  )
  .endAsync('result') as (
  queue: JobQueueRepository,
  service: NeoService
) => Promise<{ swept: true }>;
