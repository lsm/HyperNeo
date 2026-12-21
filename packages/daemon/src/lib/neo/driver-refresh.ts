import { jobEnqueueWrites } from '../../storage/repositories/job-enqueue-writes.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import type { DriverCheck } from '../drivers/types.ts';
import { Logger } from '../logger.ts';
import type { NeoService } from './service.ts';

const log = new Logger('neo-driver-refresh');

export const NEO_DRIVER_REFRESH = 'neo.work.driver.refresh';

const DRIVER_REFRESH_MS = 60_000;
const TODO_SWEEP_LEAD_MS = 5_000;

export function startDriverRefresh(
  queue: JobQueueRepository,
  checks: readonly DriverCheck[]
): () => void {
  const scheduleSweep = () =>
    void gatewayFor(queue.db)
      .call(jobEnqueueWrites, 'enqueueOrAdvancePending', {
        queue: NEO_DRIVER_REFRESH,
        payload: { scope: 'neo' },
        matchPayload: { scope: 'neo' },
        runAt: Date.now() + DRIVER_REFRESH_MS - TODO_SWEEP_LEAD_MS,
      })
      .catch((error) => log.warn('Driver refresh not queued', error));

  const interval = setInterval(() => {
    scheduleSweep();
    for (const driver of checks)
      void Promise.resolve()
        .then(() => driver.check())
        .catch((error) => log.warn('Driver check failed', error));
  }, DRIVER_REFRESH_MS);
  scheduleSweep();
  return () => clearInterval(interval);
}

export const refreshNeoDriverWork = (superpipe({})('neo-driver-refresh') as PipelineAPI)
  .input(['service'])
  .pipe(
    (service: NeoService) =>
      service.syncWorkSessions().catch((error) => log.warn('Work session sync pending', error)),
    'service'
  )
  .pipe(
    async (service: NeoService) => ({ refreshed: await service.refreshDriverWork() }),
    'service',
    'result'
  )
  .endAsync('result') as (service: NeoService) => Promise<{ refreshed: boolean }>;
