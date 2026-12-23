import { withGoalMandate, type ReadGoalMandate } from '../neo/goal-ask-link.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { Logger } from '../logger.ts';
import type { NeoAttentionEvent } from '../neo/attention/decide.ts';
import { neoDerivedId } from '../neo/derived-id.ts';
import { waitProbeExpired } from '../neo/wait-probe.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { type Job } from '../../storage/repositories/job-queue-repository.ts';
import {
  workerInputReads,
  workerInputWrites,
  type WorkerInput,
} from '../../storage/repositories/worker-input-worker.ts';
import type { JobQueueProcessor } from '../../storage/job-queue-processor.ts';
import { acpPermissionDecision, isAcpPermissionQuestion } from './acp-permission-question.ts';
import {
  isWaitingOnPrompt,
  readDriverOutcome,
  readDriverLive,
  readDriverSent,
} from '../neo/driver-work.ts';
import type { OperationCaller } from '../operations/registry.ts';
import type { WorkRef } from './types.ts';
import {
  isBusyWork,
  pickRoute,
  readWorkStatus,
  routeStatus,
  sendWork,
  workReplyInput,
  type WorkVerbDeps,
} from './work-operations.ts';

const log = new Logger('worker-input-delivery');

const TODO_START_WINDOW_MS = 30 * 60_000;

type NoticeFacts = {
  todoId: string | null;
  todo: { state: string } | null;
  closed: boolean;
  ref: { adapter: string; id: string } | null;
  message: string;
  acceptedAt: number;
};

function workerInputNotice(facts: NoticeFacts, detail: string): NeoAttentionEvent | null {
  if (!facts.todoId) return null;
  const worker = facts.ref ? `worker ${facts.ref.adapter} ${facts.ref.id}` : 'its worker';
  const input = facts.message.split('\n')[0].slice(0, 80);
  return {
    kind: 'todo.input_failed',
    subject: { type: 'todo', id: facts.todoId },
    since: facts.acceptedAt,
    facts: {
      open: !facts.closed && facts.todo?.state !== 'done',
      text: `Input for ${worker} ("${input}"): ${detail}`,
    },
  };
}

export function createWorkerInputDelivery(
  db: Database,
  deps: WorkVerbDeps & { withCommittedHomeDocument?: ReadGoalMandate },
  report: (
    id: string,
    detail: string,
    from: string,
    notice: NeoAttentionEvent | null
  ) => Promise<void>
) {
  const gateway = gatewayFor(db);
  const read = async (job: Job) => {
    const stored = await gateway.call(workerInputReads, 'read', job);
    const probe = stored.payload.caller.waitProbe;
    if (
      !stored.ref ||
      stored.closed ||
      (stored.goal && stored.goal.status !== 'active') ||
      !stored.head ||
      stored.payload.dispatched ||
      stored.outcome ||
      stored.initialOutcome ||
      (probe && waitProbeExpired(stored.probeTodo, probe, Date.now()))
    )
      return { ...stored, status: null };
    const route = routeStatus({ ref: stored.ref }, deps);
    const status =
      'reason' in route
        ? route.reason
        : await readWorkStatus(route.value, { ref: stored.ref }, deps).catch((error: unknown) => ({
            ok: false as const,
            reason: 'unreachable' as const,
            detail: String(error),
          }));
    return { ...stored, status };
  };
  type Facts = Awaited<ReturnType<typeof read>>;
  const reportId = (facts: Facts, detail: string, phase: 'failure' | 'waiting' = 'failure') =>
    facts.payload.idempotencyKey || phase === 'waiting'
      ? neoDerivedId(
          JSON.stringify([
            'worker-input-report',
            facts.payload.from,
            facts.payload.idempotencyKey ?? facts.payload.inputId,
            detail,
          ])
        )
      : facts.payload.inputId;
  const decide = (
    facts: Facts,
    now: number
  ): {
    action: 'wait' | 'fail' | 'send' | 'uncertain' | 'confirm' | 'expire';
    detail: string;
    report?: true;
    busyHyperneoId?: string;
    busyRef?: WorkRef;
  } => {
    const probe = facts.payload.caller.waitProbe;
    if (
      !facts.payload.dispatched &&
      !facts.outcome &&
      probe &&
      waitProbeExpired(facts.probeTodo, probe, now)
    )
      return { action: 'expire', detail: 'probe_expired' };
    if (facts.failure !== null) return { action: 'fail', detail: facts.failure };
    if (facts.payload.dispatched)
      return {
        action: 'uncertain',
        detail:
          'This input may not have reached the worker. Its dispatch was interrupted; inspect the worker before resending.',
      };
    if (facts.closed) return { action: 'fail', detail: 'The todo or its ask is no longer open.' };
    if (facts.initialOutcome) return { action: 'confirm', detail: '' };
    if (facts.goal?.status === 'archived' || facts.goal?.status === 'completed')
      return { action: 'fail', detail: 'The goal has ended.' };
    if (facts.goal?.status === 'paused')
      return { action: 'wait', detail: 'goal_inactive: this goal is paused.' };
    if (
      !facts.ref &&
      !facts.payload.initial &&
      now - facts.acceptedAt - facts.pausedMs >= TODO_START_WINDOW_MS
    )
      return {
        action: 'fail',
        detail: `The todo's worker did not start within ${TODO_START_WINDOW_MS / 60_000} minutes, so this input was not sent. Check what holds the todo, then send it again.`,
      };
    if (!facts.ref || !facts.head || facts.payload.initial)
      return {
        action: 'wait',
        detail: 'Waiting for the worker to start or an earlier input to finish.',
      };
    const live = facts.status?.ok
      ? readDriverLive({ kind: 'completed', value: facts.status })
      : null;
    if (live && isWaitingOnPrompt(live))
      return { action: 'fail', detail: 'needs_you: its session is waiting on the human.' };
    if (
      facts.status &&
      !facts.status.ok &&
      ['not_found', 'not_open', 'unsupported'].includes(facts.status.reason)
    )
      return { action: 'fail', detail: facts.status.detail };
    if (!live || isBusyWork(live.status))
      return {
        action: 'wait',
        ...(!live && !facts.payload.caller.quietRefusal ? { report: true as const } : {}),
        ...(live && !facts.ref.daemon && facts.ref.adapter === 'hyperneo'
          ? { busyHyperneoId: facts.ref.id }
          : {}),
        ...((live && isBusyWork(live.status)) ||
        (!facts.status?.ok && facts.status?.reason === 'busy')
          ? { busyRef: facts.ref }
          : {}),
        detail: live
          ? 'Waiting for the current worker turn to end.'
          : facts.status && !facts.status.ok
            ? facts.status.detail
            : 'Worker status is unavailable.',
      };
    if (
      live?.turnQuestion &&
      isAcpPermissionQuestion(live.turnQuestion) &&
      !acpPermissionDecision(facts.message)
    )
      return { action: 'wait', detail: 'Waiting for the held permission request to be answered.' };
    return { action: 'send', detail: '' };
  };
  const reportFailure = async (
    job: Job,
    facts: Facts,
    outcome: Extract<ReturnType<typeof readDriverOutcome>, { failure: string }> & { notSent?: true }
  ) => {
    if (!(await gateway.call(workerInputWrites, 'recordFailure', job, outcome)))
      return { fenced: true };
    try {
      if (!facts.payload.caller.quietRefusal)
        await report(
          reportId(facts, outcome.failure),
          outcome.failure,
          facts.payload.from,
          workerInputNotice(facts, outcome.failure)
        );
    } catch (error) {
      const detail = `Worker failure notification is pending: ${String(error)}`;
      await gateway.call(workerInputWrites, 'wait', job, detail);
      return { waiting: detail };
    }
    await gateway.call(workerInputWrites, 'settle', job, outcome);
    return { failure: outcome.failure };
  };
  const apply = async (job: Job, facts: Facts, plan: ReturnType<typeof decide>) => {
    if (plan.action === 'expire') {
      await gateway.call(workerInputWrites, 'settle', job, { failure: plan.detail, notSent: true });
      return { outcome: plan.detail };
    }
    if (plan.action === 'confirm') {
      await gateway.call(workerInputWrites, 'settle', job, facts.initialOutcome!);
      return { inputId: facts.payload.inputId };
    }
    if (plan.action === 'wait') {
      let reported = false;
      if (plan.report && !facts.payload.waitReported) {
        try {
          await report(
            `${reportId(facts, plan.detail, 'waiting')}:waiting`,
            plan.detail,
            facts.payload.from,
            workerInputNotice(facts, plan.detail)
          );
          reported = true;
        } catch {
          reported = false;
        }
      }
      await gateway.call(
        workerInputWrites,
        'wait',
        job,
        plan.detail,
        reported,
        undefined,
        plan.busyHyperneoId,
        plan.busyRef
      );
      return { waiting: plan.detail };
    }
    if (plan.action === 'fail' || plan.action === 'uncertain')
      return reportFailure(job, facts, {
        failure: plan.detail,
        ...(plan.action === 'fail' && !facts.payload.dispatched && !facts.payload.initial
          ? { notSent: true as const }
          : {}),
      });
    const ref = facts.ref!;
    const route = pickRoute('send', ref, deps.adapters());
    if ('reason' in route) {
      await gateway.call(workerInputWrites, 'wait', job, route.reason.detail);
      return { waiting: route.reason.detail };
    }
    const dispatch = await withGoalMandate(facts.goal, deps.withCommittedHomeDocument, (saved) =>
      gateway.call(workerInputWrites, 'dispatch', job, saved)
    );
    if (typeof dispatch === 'object') {
      if ('refused' in dispatch)
        return reportFailure(job, facts, { failure: dispatch.refused, notSent: true });
      await gateway.call(workerInputWrites, 'wait', job, dispatch.held);
      return { waiting: dispatch.held };
    }
    if (!dispatch) {
      await gateway.call(
        workerInputWrites,
        'wait',
        job,
        'Worker input state changed before dispatch.'
      );
      return { waiting: 'state_changed' };
    }
    try {
      const input = workReplyInput(
        { ref, message: facts.message, idempotencyKey: facts.payload.idempotencyKey },
        facts.payload.from,
        facts.payload.caller,
        deps
      );
      const result = await sendWork(
        route.value,
        input,
        facts.payload.from,
        facts.payload.caller,
        deps
      );
      const outcome = readDriverOutcome(
        { verb: 'send', ref },
        { kind: 'completed', value: result }
      );
      if ('failure' in outcome)
        return reportFailure(job, facts, {
          ...outcome,
          ...(!result.ok && result.notSent ? { notSent: true as const } : {}),
        });
      const sent = facts.status
        ? readDriverSent(
            { kind: 'completed', value: facts.status },
            facts.message,
            facts.todo?.createdAt ?? 0
          )
        : null;
      await gateway.call(
        workerInputWrites,
        'settle',
        job,
        outcome,
        sent && 'ref' in outcome
          ? { ...sent, receipt: outcome.receipt, delivery: outcome.delivery }
          : null
      );
      return { inputId: facts.payload.inputId };
    } catch (error) {
      const detail = `This input may not have reached the worker: ${String(error)}`;
      return reportFailure(job, facts, { failure: detail });
    }
  };
  const deliver = (superpipe({})('deliver-worker-input') as PipelineAPI)
    .input(['job'])
    .pipe(read, 'job', 'facts')
    .pipe(() => Date.now(), 'facts', 'now')
    .pipe(decide, ['facts', 'now'], 'plan')
    .pipe(apply, ['job', 'facts', 'plan'], 'result')
    .endAsync('result') as (job: Job) => Promise<Record<string, unknown>>;
  let active = false;
  const run = async (job: Job) => {
    if (active) {
      await gateway.call(workerInputWrites, 'wait', job, null, false, 1000);
      return { waiting: 'dispatcher' };
    }
    active = true;
    try {
      return await deliver(job);
    } finally {
      active = false;
    }
  };
  return {
    accept: (input: WorkerInput, from: string, caller: OperationCaller) =>
      gateway.call(workerInputWrites, 'accept', input, from, caller),
    run,
    retireDead: (job: Job) => gateway.call(workerInputWrites, 'retireDead', job),
  };
}

export function registerWorkerInputDelivery(
  processor: JobQueueProcessor,
  delivery: ReturnType<typeof createWorkerInputDelivery>
) {
  processor.register('worker_input', delivery.run, {
    dequeueMode: { kind: 'session-fifo' },
    onDead: (job) => {
      void delivery
        .retireDead(job)
        .catch((error: unknown) => log.warn('Failed to retain an exhausted worker input:', error));
    },
  });
}
