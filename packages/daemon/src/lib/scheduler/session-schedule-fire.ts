import { hostname } from 'node:os';
import { invokeOperation } from '../operations/invoke.ts';
import type { OperationRegistryProvider } from '../operations/registry.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { planScheduledTodo } from './scheduled-task.ts';
import { sessionScheduleProgressReads } from '../../storage/repositories/session-schedule-progress-worker.ts';
import { sessionScheduleRunWrites } from '../../storage/repositories/session-schedule-run-write.ts';
import type { Job } from '../../storage/repositories/job-queue-repository.ts';
import type { SessionSchedule } from '../../storage/repositories/session-schedule-repository.ts';
import type { WorkRef, WorkStatus } from '../drivers/types.ts';
import type { SessionScheduler, ScheduleWakeUpdate } from './session-schedules.ts';

export type ScheduleTargetStatus = WorkStatus | 'archived' | 'not_found' | 'not_open';

export interface ScheduleFireDeps {
  scheduler: SessionScheduler;
  operations?: OperationRegistryProvider;
  workspaceRoot?: string;
  notified?(conversationId: string): void;
  tellNeo?(key: string, text: string): Promise<boolean>;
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
  text: string;
  wakeUpdate?: ScheduleWakeUpdate;
  expiresAt?: number;
};
type Gate<T> = { value: T } | { reason: Outcome };

function targetSkip(status: ScheduleTargetStatus, waitProbe: boolean, alwaysFire = false) {
  if (status === 'not_found' || status === 'not_open' || status === 'archived')
    return 'target_gone';
  if (
    (status === 'stopped' && !waitProbe) ||
    (!alwaysFire && (status === 'running' || status === 'queued'))
  )
    return 'skipped_busy';
  return status === 'needs_you' && !alwaysFire ? 'skipped_needs_you' : null;
}

type EndReason = 'target_gone' | 'source_gone';

const undeliveredNotice = ({ id, target, note }: SessionSchedule, reason: EndReason) =>
  `Schedule ${id} came due for conversation ${target.adapter}:${target.id}, but ${reason === 'target_gone' ? 'that conversation is archived or gone' : 'this kind of schedule no longer exists'}, so the schedule has ended and nothing was sent there. If this work is still unfinished, add a todo for it; otherwise do nothing. Its note:\n${note ?? ''}`;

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
  const endUndelivered = async (job: Job, schedule: SessionSchedule, reason: EndReason) => {
    const told =
      !deps.tellNeo ||
      (reason === 'target_gone' && schedule.sourceKind !== 'reminder') ||
      (await deps
        .tellNeo(`schedule-ended:${schedule.id}`, undeliveredNotice(schedule, reason))
        .catch(() => false));
    return skipRun(job, schedule, told ? reason : 'skipped_busy');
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
          if (!job.claimToken) return { reason: { outcome: 'superseded' } };
          const claim = { scheduleId: schedule.id, jobId: job.id, claimToken: job.claimToken };
          const ready = await gatewayFor(scheduler.db).call(
            sessionScheduleRunWrites,
            'prepareTask',
            claim,
            Date.now()
          );
          if ('outcome' in ready)
            return ready.outcome === 'target_gone'
              ? skipRun(job, schedule, ready.outcome)
              : { reason: { outcome: 'superseded' } };
          try {
            if (!deps.operations) throw new Error('Todo admission is unavailable');
            const folder = ready.folder || deps.workspaceRoot?.trim();
            const result = await invokeOperation(
              deps.operations(),
              'neo.todo.add',
              planScheduledTodo(
                schedule.id,
                ready.note,
                folder ? { machine: hostname(), folder, name: folder } : undefined
              ),
              { source: 'internal', role: 'neo', sessionId: ready.owner, scheduledTodo: claim }
            );
            if (result.kind !== 'completed') throw new Error(result.message);
            const receipt = result.value as { ok: boolean; reason?: string };
            if (receipt.ok) return { reason: { outcome: 'fired' } };
            if (receipt.reason === 'target_gone') return skipRun(job, schedule, receipt.reason);
            if (receipt.reason === 'superseded') return { reason: { outcome: receipt.reason } };
            throw new Error(receipt.reason ?? 'Todo admission failed');
          } catch (error) {
            if (job.retryCount < job.maxRetries) throw error;
            return skipRun(job, schedule, 'failed');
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
        if (!scheduler.source(schedule.sourceKind))
          return endUndelivered(job, schedule, 'source_gone');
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
        if (skip === 'target_gone') return endUndelivered(job, schedule, 'target_gone');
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
              text: `${source.label?.(schedule.sourceId, schedule.note) ?? 'This schedule'} reached its daily run limit of ${limit}; due times are skipped until runs from the last 24 hours age out.`,
            },
          };
        }
        const facts = probeFacts ?? (await scheduler.facts(schedule));
        if (!facts) return skipRun(job, schedule, 'source_gone');
        if (facts === 'not_due') return skipRun(job, schedule, 'skipped_not_due');
        return {
          value: {
            schedule,
            outcome: 'fired',
            wakeUpdate: facts.wakeUpdate,
            expiresAt: facts.expiresAt,
            text: facts.summary,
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
        { schedule, outcome, text, wakeUpdate, expiresAt }: Delivery,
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
        if (delivery === 'target_gone')
          return (await endUndelivered(job, schedule, 'target_gone')).reason;
        if (delivery === 'unconfirmed')
          return {
            outcome: (await scheduler.finishRun(
              schedule,
              'skipped_delivery_unconfirmed',
              messageId
            ))
              ? 'skipped_delivery_unconfirmed'
              : 'superseded',
          };
        return {
          outcome: (await scheduler.finishRun(schedule, outcome, messageId))
            ? outcome
            : 'superseded',
        };
      },
      ['run', 'job'],
      'run'
    )
    .endAsync('run') as (job: Job) => Promise<Outcome>;
}
