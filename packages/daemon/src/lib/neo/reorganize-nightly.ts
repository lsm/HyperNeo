import { jobEnqueueWrites } from '../../storage/repositories/job-enqueue-writes.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { Job, JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import { isNeoUnattendedCleanup } from './project-cleanup.ts';
import { neoTopicList, type NeoTopicCount } from './plan-context.ts';
import type { NeoReorganized } from './reorganize-operation.ts';

export const NEO_TOPICS_REORGANIZE_NIGHTLY = 'neo.projects.reorganize.nightly';
export const NEO_REORGANIZE_IDLE_MS = 3 * 60 * 60 * 1000;
export const NEO_REORGANIZE_EVERY_MS = 20 * 60 * 60 * 1000;

export interface NeoNightlyReorganizeDeps {
  now(): number;
  lastHumanAt(): Promise<number | null>;
  reorganize(): Promise<NeoReorganized>;
  log(line: string): void;
  topics(): Promise<NeoTopicCount[]>;
  wake(key: string, text: string): Promise<boolean>;
}

type NightlyPlan = { lastRunAt: number | null; nextAt: number; run: boolean };
type NightlyResult = { ran: false; nextAt: number } | { ran: true };

export function planNeoNightlyReorganize(
  now: number,
  lastHumanAt: number | null,
  lastRunAt: number | null
): NightlyPlan {
  const dueAt = lastRunAt === null ? now : lastRunAt + NEO_REORGANIZE_EVERY_MS;
  const idleAt = lastHumanAt === null ? now : lastHumanAt + NEO_REORGANIZE_IDLE_MS;
  const readyAt = Math.max(dueAt, idleAt);
  return readyAt <= now
    ? { lastRunAt: now, nextAt: now + NEO_REORGANIZE_EVERY_MS, run: true }
    : { lastRunAt, nextAt: readyAt, run: false };
}

export async function scheduleNeoNightlyReorganize(
  queue: JobQueueRepository,
  runAt: number,
  lastRunAt: number | null
): Promise<void> {
  await gatewayFor(queue.db).call(jobEnqueueWrites, 'enqueueUniquePending', {
    queue: NEO_TOPICS_REORGANIZE_NIGHTLY,
    payload: { scope: 'neo', lastRunAt },
    matchPayload: { scope: 'neo' },
    activeStatuses: ['pending'],
    runAt,
  });
}

export function requireNeoNightlyDue(
  plan: NightlyPlan
): { value: NightlyPlan } | { reason: NightlyResult } {
  return plan.run ? { value: plan } : { reason: { ran: false, nextAt: plan.nextAt } };
}

function readLastRunAt(job: Job): number | null {
  const value = job.payload.lastRunAt;
  return typeof value === 'number' ? value : null;
}

export const runNeoNightlyReorganize = (
  superpipe({})('neo-topics-reorganize-nightly') as PipelineAPI
)
  .input(['job', 'queue', 'deps'])
  .pipe(
    async (job: Job, deps: NeoNightlyReorganizeDeps) =>
      planNeoNightlyReorganize(deps.now(), await deps.lastHumanAt(), readLastRunAt(job)),
    ['job', 'deps'],
    'plan'
  )
  .pipe(
    (queue: JobQueueRepository, plan: NightlyPlan) =>
      scheduleNeoNightlyReorganize(queue, plan.nextAt, plan.lastRunAt),
    ['queue', 'plan']
  )
  .pipe(requireNeoNightlyDue, 'plan', 'result:result')
  .pipe(
    async (job: Job, deps: NeoNightlyReorganizeDeps): Promise<NightlyResult> => {
      const run = await deps.reorganize();
      const { cleanupPlanned, cleanupFailed } = run;
      const cleaned = cleanupPlanned.filter(isNeoUnattendedCleanup).length - cleanupFailed.length;
      deps.log(
        `neo reorganize: nightly run applied ${cleaned} cleanup step(s), left ${cleanupPlanned.length - cleaned - cleanupFailed.length} merge(s) for apply: true`
      );
      return { ran: true };
    },
    ['job', 'deps'],
    'result'
  )
  .pipe(
    async (deps: NeoNightlyReorganizeDeps, plan: NightlyPlan, result: NightlyResult) => {
      const list = neoTopicList(await deps.topics());
      if (list.length > 1)
        await deps.wake(
          `neo-topic-tidy:${plan.lastRunAt}`,
          `Daily topic tidy. Topics you picked on asks, with their ask counts: ${list.join(', ')}. If two of them name the same lasting area, fold the smaller into the other with neo.topic.merge {from, to}; otherwise change nothing.`
        );
      return result;
    },
    ['deps', 'plan', 'result'],
    'result'
  )
  .endAsync('result') as (
  job: Job,
  queue: JobQueueRepository,
  deps: NeoNightlyReorganizeDeps
) => Promise<NightlyResult>;
