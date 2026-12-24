import { scheduleUniqueJob } from '../../../daemon/src/storage/repositories/job-enqueue-writes.ts';
import type {
  Job,
  JobQueueRepository,
} from '../../../daemon/src/storage/repositories/job-queue-repository.ts';
import type { AgentMemoryRepository } from '../storage/agent-memory-repository.ts';
import { MEMORY_CONSOLIDATION } from '../job-queue-constants.ts';

const NEXT_RUN_DELAY_MS = 24 * 60 * 60 * 1000;

export function createMemoryConsolidationHandler(
  memoryRepo: AgentMemoryRepository,
  jobQueue?: JobQueueRepository
) {
  return async (job: Job): Promise<Record<string, unknown>> => {
    const nextRunAt = Date.now() + NEXT_RUN_DELAY_MS;
    if (jobQueue) await enqueueMemoryConsolidationIfMissing(jobQueue, nextRunAt);
    const result = await memoryRepo.consolidateAsync(buildConsolidationOptions(job.payload));
    return { ...result, nextRunAt };
  };
}

export async function enqueueMemoryConsolidationIfMissing(
  jobQueue: JobQueueRepository,
  runAt = Date.now()
): Promise<void> {
  await scheduleUniqueJob(jobQueue, MEMORY_CONSOLIDATION, runAt);
}

function buildConsolidationOptions(payload: Record<string, unknown>) {
  return {
    ...(readOptionalString(payload.spaceId)
      ? { spaceId: readOptionalString(payload.spaceId) }
      : {}),
    ...(readOptionalNumber(payload.staleTtlMs) !== undefined
      ? { staleTtlMs: readOptionalNumber(payload.staleTtlMs) }
      : {}),
    ...(readOptionalNumber(payload.duplicateJaccardThreshold) !== undefined
      ? { duplicateJaccardThreshold: readOptionalNumber(payload.duplicateJaccardThreshold) }
      : {}),
    ...(readOptionalNumber(payload.coreLimit) !== undefined
      ? { coreLimit: readOptionalNumber(payload.coreLimit) }
      : {}),
  };
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
