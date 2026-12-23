import superpipe, { type PipelineAPI } from 'superpipe';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import type { ScheduledTaskClaim } from '../../storage/repositories/session-repository.ts';
import { sessionScheduleProgressReads } from '../../storage/repositories/session-schedule-progress-worker.ts';
import {
  ScheduledTaskDispatchRefused,
  sessionScheduleRunWrites,
} from '../../storage/repositories/session-schedule-run-write.ts';
import type { Job } from '../../storage/repositories/job-queue-repository.ts';
import type { SessionSchedule } from '../../storage/repositories/session-schedule-repository.ts';
import type { WorkRef, WorkStatus } from '../drivers/types.ts';
import type { SessionScheduler, ScheduleWakeUpdate } from './session-schedules.ts';

export type ScheduleTargetStatus = WorkStatus | 'archived' | 'not_found' | 'not_open';

export interface ScheduleFireDeps {
  scheduler: SessionScheduler;
  openTask?(
    sessionId: string,
    title: string,
    ownerSessionId: string,
    claim: ScheduledTaskClaim
  ): Promise<void>;
  notified?(conversationId: string): void;
  status(target: WorkRef): Promise<ScheduleTargetStatus>;
  deliver(
    schedule: SessionSchedule,
    messageId: string,
    text: string,
    expiresAt?: number,
    wakeUpdate?: ScheduleWakeUpdate
  ): Promise<void | 'target_gone' | 'unconfirmed'>;
}

type Outcome = { outcome: string };
type Run = {
  schedule: SessionSchedule;
  probeFacts?: NonNullable<Awaited<ReturnType<SessionScheduler['facts']>>>;
};
type Delivery = {
  schedule: SessionSchedule;
  outcome: 'fired' | 'skipped_budget';
  digest: string | null;
  text: string;
  wakeUpdate?: ScheduleWakeUpdate;
  expiresAt?: number;
};
type Gate<T> = { value: T } | { reason: Outcome };

function targetSkip(status: ScheduleTargetStatus, waitProbe: boolean, alwaysFire = false) {
  if (status === 'not_found' || status === 'not_open' || (waitProbe && status === 'archived'))
    return 'target_gone';
  if (
    status === 'archived' ||
    (status === 'stopped' && !waitProbe) ||
    (!alwaysFire && (status === 'running' || status === 'queued'))
  )
    return 'skipped_busy';
  return status === 'needs_you' && !alwaysFire ? 'skipped_needs_you' : null;
}

export function createSessionScheduleFire(deps: ScheduleFireDeps) {
  const { scheduler } = deps;
  const skipRun = async (
    job: Job,
    schedule: SessionSchedule,
    outcome: string
  ): Promise<{ reason: Outcome }> => {
    const saved = await gatewayFor(scheduler.db).call(
      sessionScheduleRunWrites,
      'skip',
      schedule,
      outcome,
      job.id,
      job.claimToken,
      Date.now()
    );
    return { reason: { outcome: saved ? outcome : 'superseded' } };
  };
  return (superpipe({})('sessionSchedule.fire') as PipelineAPI)
    .input(['job'])
    .pipe(
      async (job: Job): Promise<Gate<SessionSchedule>> => {
        const schedule = await scheduler.startRun(job);
        return schedule ? { value: schedule } : { reason: { outcome: 'superseded' } };
      },
      'job',
      'result:run'
    )
    .pipe(
      async (schedule: SessionSchedule, job: Job): Promise<Gate<SessionSchedule>> => {
        if (schedule.sourceKind === 'scheduled_task') {
          const gateway = gatewayFor(scheduler.db);
          const owner = await gateway.call(sessionScheduleProgressReads, 'directOwner');
          if (!owner || owner !== schedule.createdBySession)
            return skipRun(job, schedule, 'target_gone');
          const id = ['scheduled', schedule.id, schedule.nextRunAt].join(':');
          if (!deps.openTask) throw new Error('Scheduled sessions unavailable');
          const claim = { scheduleId: schedule.id, jobId: job.id, claimToken: job.claimToken };
          try {
            await deps.openTask(
              id,
              schedule.note?.split('\n')[0].slice(0, 100) ?? 'Scheduled task',
              owner,
              claim
            );
            return { reason: { outcome: 'fired' } };
          } catch (error) {
            if (error instanceof ScheduledTaskDispatchRefused)
              return { reason: { outcome: error.outcome } };
            if (job.retryCount < job.maxRetries) throw error;
            const { outcome } = await gateway.call(
              sessionScheduleRunWrites,
              'dispatchTask',
              claim,
              id,
              Date.now()
            );
            if (outcome === 'failed') deps.notified?.(owner.slice(4));
            return { reason: { outcome } };
          }
        }
        if (schedule.sourceKind !== 'direct_reminder') return { value: schedule };
        const result = await gatewayFor(scheduler.db).call(
          sessionScheduleRunWrites,
          'notify',
          schedule.id,
          job.id,
          job.claimToken,
          Date.now()
        );
        if (result.outcome === 'fired' && result.created) deps.notified?.(result.conversationId);
        return { reason: { outcome: result.outcome } };
      },
      ['run', 'job'],
      'result:run'
    )
    .pipe(
      async (schedule: SessionSchedule, job: Job): Promise<Gate<Run>> => {
        if (schedule.sourceKind !== 'wait_probe') return { value: { schedule } };
        const facts = await scheduler.facts(schedule);
        if (!facts) return skipRun(job, schedule, 'source_gone');
        if (facts === 'not_due') return skipRun(job, schedule, 'skipped_not_due');
        return { value: { schedule, probeFacts: facts } };
      },
      ['run', 'job'],
      'result:run'
    )
    .pipe(
      async (run: Run, job: Job): Promise<Gate<Run>> => {
        const { schedule } = run;
        const status = await deps.status(schedule.target);
        const alwaysFire = scheduler.source(schedule.sourceKind)?.alwaysFire;
        const skip = targetSkip(status, schedule.sourceKind === 'wait_probe', alwaysFire);
        return skip ? skipRun(job, schedule, skip) : { value: run };
      },
      ['run', 'job'],
      'result:run'
    )
    .pipe(
      async ({ schedule, probeFacts }: Run, job: Job): Promise<Gate<Delivery>> => {
        const source = scheduler.source(schedule.sourceKind);
        if (!source) throw new Error(`Unregistered schedule source: ${schedule.sourceKind}`);
        const limit = source.dailyRunLimit?.(schedule.sourceId) ?? null;
        const day =
          limit === null
            ? null
            : scheduler.repo.budgetRuns(
                schedule.sourceKind,
                schedule.sourceId,
                Date.now() - 86_400_000
              );
        if (limit !== null && day && day.fired >= limit) {
          if (day.noticed) return skipRun(job, schedule, 'skipped_budget');
          return {
            value: {
              schedule,
              outcome: 'skipped_budget',
              digest: schedule.factsDigest,
              text: `${source.label?.(schedule.sourceId, schedule.note) ?? 'This schedule'} reached its daily run limit of ${limit}; due times are skipped until runs from the last 24 hours age out.`,
            },
          };
        }
        const facts = probeFacts ?? (await scheduler.facts(schedule));
        if (!facts) return skipRun(job, schedule, 'source_gone');
        if (facts === 'not_due') return skipRun(job, schedule, 'skipped_not_due');
        const nudge = facts.digest === schedule.factsDigest;
        if (nudge && limit === null && !source.alwaysFire) {
          const quiet = { ...schedule, dueCount: schedule.dueCount + 1 };
          return skipRun(job, quiet, 'skipped_unchanged');
        }
        const text = await source.message(schedule.sourceId, { summary: facts.summary, nudge });
        if (text === null) return skipRun(job, schedule, 'source_gone');
        return {
          value: {
            schedule,
            outcome: 'fired',
            digest: facts.digest,
            wakeUpdate: facts.wakeUpdate,
            expiresAt: facts.expiresAt,
            text,
          },
        };
      },
      ['run', 'job'],
      'result:run'
    )
    .pipe(
      async (delivery: Delivery, job: Job): Promise<Gate<Delivery>> => {
        const current = await gatewayFor(scheduler.db).call(
          sessionScheduleProgressReads,
          'dispatchCurrent',
          delivery.schedule.id,
          job.id,
          job.claimToken
        );
        return current ? { value: delivery } : { reason: { outcome: 'superseded' } };
      },
      ['run', 'job'],
      'result:run'
    )
    .pipe(
      async (
        { schedule, outcome, digest, text, wakeUpdate, expiresAt }: Delivery,
        job: Job
      ): Promise<Outcome> => {
        const occurrence =
          schedule.cadence.kind === 'once' ? schedule.cadence.at : schedule.nextRunAt;
        const messageId = `schedule:${schedule.id}:${occurrence}`;
        const deliver = scheduler.source(schedule.sourceKind)?.deliver;
        const bound =
          !deliver ||
          scheduler.repo.applyWakeNoteUpdate(
            schedule.id,
            wakeUpdate && {
              ...wakeUpdate,
              pendingJobId: schedule.pendingJobId,
            }
          );
        const delivery = bound
          ? await (deliver ?? deps.deliver)(schedule, messageId, text, expiresAt, wakeUpdate)
          : 'unconfirmed';
        if (delivery === 'target_gone') return (await skipRun(job, schedule, 'target_gone')).reason;
        if (delivery === 'unconfirmed')
          return {
            outcome: (await scheduler.finishRun(
              schedule,
              'skipped_delivery_unconfirmed',
              schedule.factsDigest,
              messageId
            ))
              ? 'skipped_delivery_unconfirmed'
              : 'superseded',
          };
        return {
          outcome: (await scheduler.finishRun(schedule, outcome, digest, messageId))
            ? outcome
            : 'superseded',
        };
      },
      ['run', 'job'],
      'run'
    )
    .endAsync('run') as (job: Job) => Promise<Outcome>;
}
