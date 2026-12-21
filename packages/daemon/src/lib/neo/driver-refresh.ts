import { jobEnqueueWrites } from '../../storage/repositories/job-enqueue-writes.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import type { DriverCheck } from '../drivers/types.ts';
import { Logger } from '../logger.ts';
import type { NeoService } from './service.ts';

const log = new Logger('neo-driver-refresh');

export const NEO_DRIVER_REFRESH = 'neo.work.driver.refresh';

export async function scheduleDriverRefresh(queue: JobQueueRepository): Promise<void> {
  await gatewayFor(queue.db).call(jobEnqueueWrites, 'enqueueUniquePending', {
    queue: NEO_DRIVER_REFRESH,
    payload: { scope: 'neo' },
    matchPayload: { scope: 'neo' },
    activeStatuses: ['pending'],
    runAt: Date.now() + 60_000,
  });
}

function startDriverChecks(checks: readonly DriverCheck[]): void {
  for (const driver of checks) void driver.check();
}

export const refreshNeoDriverWork = (superpipe({})('neo-driver-refresh') as PipelineAPI)
  .input(['queue', 'service', 'checks'])
  .pipe(scheduleDriverRefresh, 'queue')
  .pipe(
    (service: NeoService) =>
      service.syncWorkSessions().catch((error) => log.warn('Work session sync pending', error)),
    'service'
  )
  .pipe(
    async (service: NeoService) => (await Promise.allSettled([service.refreshDriverWork()]))[0],
    'service',
    'todos'
  )
  .pipe(startDriverChecks, 'checks')
  .pipe(
    (todos: PromiseSettledResult<boolean>) => {
      if (todos.status === 'rejected') throw todos.reason;
      return { refreshed: todos.value };
    },
    'todos',
    'result'
  )
  .endAsync('result') as (
  queue: JobQueueRepository,
  service: NeoService,
  checks: readonly DriverCheck[]
) => Promise<{ refreshed: boolean }>;
