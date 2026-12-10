import superpipe, { type PipelineAPI } from 'superpipe';
import type { Job } from '../../storage/repositories/job-queue-repository.ts';
import type { SessionSchedule } from '../../storage/repositories/session-schedule-repository.ts';
import type { WorkRef, WorkStatus } from '../drivers/types.ts';
import type { SessionScheduler, ScheduleWakeUpdate } from './session-schedules.ts';

export type ScheduleTargetStatus = WorkStatus | 'archived' | 'not_found' | 'not_open';

export interface ScheduleFireDeps {
  scheduler: SessionScheduler;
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
  commit?: () => void;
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
  const finish = (
    schedule: SessionSchedule,
    outcome: string,
    commit?: () => void
  ): { reason: Outcome } => {
    scheduler.finishRun(schedule, outcome, undefined, undefined, Date.now(), commit);
    return { reason: { outcome } };
  };
  return (superpipe({})('sessionSchedule.fire') as PipelineAPI)
    .input(['job'])
    .pipe(
      (job: Job): Gate<SessionSchedule> => {
        const { scheduleId } = job.payload as { scheduleId: string };
        const row = scheduler.repo.get(scheduleId);
        if (!row || row.status !== 'active' || row.pendingJobId !== job.id)
          return { reason: { outcome: 'superseded' } };
        const counted = scheduler.repo.countDue(
          row.id,
          job.id,
          row.nextRunAt ?? job.runAt,
          Date.now()
        );
        return counted ? { value: counted } : { reason: { outcome: 'superseded' } };
      },
      'job',
      'result:run'
    )
    .pipe(
      async (schedule: SessionSchedule): Promise<Gate<Run>> => {
        if (schedule.sourceKind !== 'wait_probe') return { value: { schedule } };
        const facts = await scheduler.facts(schedule);
        if (!facts) return finish(schedule, 'source_gone');
        if (facts === 'not_due') return finish(schedule, 'skipped_not_due');
        return { value: { schedule, probeFacts: facts } };
      },
      'run',
      'result:run'
    )
    .pipe(
      async (run: Run): Promise<Gate<Run>> => {
        const { schedule } = run;
        const status = await deps.status(schedule.target);
        const alwaysFire = scheduler.source(schedule.sourceKind)?.alwaysFire;
        const skip = targetSkip(status, schedule.sourceKind === 'wait_probe', alwaysFire);
        return skip ? finish(schedule, skip) : { value: run };
      },
      'run',
      'result:run'
    )
    .pipe(
      async ({ schedule, probeFacts }: Run): Promise<Gate<Delivery>> => {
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
          if (day.noticed) return finish(schedule, 'skipped_budget');
          return {
            value: {
              schedule,
              outcome: 'skipped_budget',
              digest: schedule.factsDigest,
              text: `${source.label?.(schedule.sourceId) ?? 'This schedule'} reached its daily run limit of ${limit}; due times are skipped until runs from the last 24 hours age out.`,
            },
          };
        }
        const facts = probeFacts ?? (await scheduler.facts(schedule));
        if (!facts) return finish(schedule, 'source_gone');
        if (facts === 'not_due') return finish(schedule, 'skipped_not_due');
        const nudge = facts.digest === schedule.factsDigest;
        if (nudge && limit === null && !source.alwaysFire) {
          const quiet = { ...schedule, dueCount: schedule.dueCount + 1 };
          return finish(quiet, 'skipped_unchanged');
        }
        const text = await source.message(schedule.sourceId, { summary: facts.summary, nudge });
        if (text === null) return finish(schedule, 'source_gone');
        return {
          value: {
            schedule,
            outcome: 'fired',
            digest: facts.digest,
            commit: facts.commit,
            wakeUpdate: facts.wakeUpdate,
            expiresAt: facts.expiresAt,
            text,
          },
        };
      },
      'run',
      'result:run'
    )
    .pipe(
      async ({
        schedule,
        outcome,
        digest,
        text,
        commit,
        wakeUpdate,
        expiresAt,
      }: Delivery): Promise<Outcome> => {
        const current = scheduler.repo.get(schedule.id);
        if (current?.status !== 'active' || current.pendingJobId !== schedule.pendingJobId)
          return { outcome: 'superseded' };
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
        if (delivery === 'target_gone') return finish(schedule, 'target_gone').reason;
        if (delivery === 'unconfirmed')
          return {
            outcome: scheduler.finishRun(
              schedule,
              'skipped_delivery_unconfirmed',
              schedule.factsDigest,
              messageId
            )
              ? 'skipped_delivery_unconfirmed'
              : 'superseded',
          };
        return {
          outcome: scheduler.finishRun(schedule, outcome, digest, messageId, Date.now(), commit)
            ? outcome
            : 'superseded',
        };
      },
      'run',
      'run'
    )
    .endAsync('run') as (job: Job) => Promise<Outcome>;
}
