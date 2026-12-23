import superpipe, { type PipelineAPI } from 'superpipe';
import { restoreNeoGoalStep } from '../../lib/neo/goal-sink.ts';
import type { GoalStepReopen } from './goal-step-worker.ts';
import type { WorkRef } from '../../lib/drivers/types.ts';
import { waitProbeExpired, waitProbeTodoId } from '../../lib/neo/wait-probe.ts';
import type { OperationCaller } from '../../lib/operations/registry.ts';
import { ChangeRecorder, defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import type { Database } from '../sqlite-compat.ts';
import { JobQueueRepository, type Job } from './job-queue-repository.ts';
import {
  acceptWorkDeliveryInput,
  WorkDeliveryInputRepository,
  recordWorkDeliveryOutcome,
} from './work-delivery-input-repository.ts';
import { NeoTodoSessionRepository, neoWorkerKey } from './neo-todo-session-repository.ts';
import { NeoAskTodoRepository } from './neo-ask-todo-repository.ts';
import { readDriverOutcome, type DriverSent } from '../../lib/neo/driver-work.ts';
import { hyperneoSessionBusy } from '../../lib/drivers/hyperneo-adapter.ts';
import { readHyperneoSession } from './hyperneo-adapter-reads.ts';

const OWN_DELIVERY_WINDOW_MS = 2 * 60_000;
const OWN_DELIVERY_RETRY_MS = 3_000;

export type WorkerInput = {
  message: string;
  todoId?: string;
  notice?: boolean;
  ref?: WorkRef;
  idempotencyKey?: string;
  continuation?: boolean;
};
export type WorkerInputPayload = {
  inputId: string;
  caller: OperationCaller;
  from: string;
  sessionId: string;
  idempotencyKey?: string;
  continuation?: boolean;
  initial?: boolean;
  dispatched?: boolean;
  waitReported?: boolean;
  reopen?: GoalStepReopen;
};

function releasePendingInputs(db: Database, goalId: string): number {
  return db
    .prepare(`UPDATE job_queue SET run_at = 0
      WHERE queue = 'worker_input' AND status = 'pending'
      AND json_extract(payload, '$.inputId') IN (
        SELECT i.id FROM work_delivery_inputs i
        JOIN neo_todos t ON t.id = i.todo_id
        JOIN neo_matters m ON m.id = t.matter_id
        WHERE m.goal_id = ? AND i.outcome IS NULL
      )`)
    .run(goalId).changes;
}

const resumeGoalInputs = (superpipe({})('goal.resumeInputs') as PipelineAPI)
  .input(['db', 'goalId'])
  .pipe(releasePendingInputs, ['db', 'goalId'], 'count')
  .end('count') as (db: Database, goalId: string) => number;

function pullNextInputForward(db: Database, sessionId: string): number {
  return db
    .prepare(`UPDATE job_queue SET run_at = MIN(run_at, ?) WHERE id = (
      SELECT id FROM job_queue
      WHERE queue = 'worker_input' AND status = 'pending'
        AND json_extract(payload, '$.sessionId') = ?
      ORDER BY created_at, rowid LIMIT 1)`)
    .run(Date.now() + OWN_DELIVERY_RETRY_MS, sessionId).changes;
}

const wakeNextInput = (superpipe({})('worker.wakeNextInput') as PipelineAPI)
  .input(['db', 'sessionId'])
  .pipe(pullNextInputForward, ['db', 'sessionId'], 'count')
  .end('count') as (db: Database, sessionId: string) => number;

export class WorkerInputJobs {
  constructor(
    private readonly db: Database,
    private readonly reactiveDb?: Pick<ReactiveDatabase, 'notifyChange'>
  ) {}

  private recordOutcome(
    job: Job,
    input: Parameters<typeof recordWorkDeliveryOutcome.run>[1]
  ): void {
    const recorded = new ChangeRecorder();
    const reopen = input.outcome.notSent && (job.payload as WorkerInputPayload).reopen;
    const outcome = reopen ? { ...input.outcome, reopen } : input.outcome;
    recordWorkDeliveryOutcome.run(this.db, { ...input, outcome }, recorded);
    if (reopen) {
      const { todo } = this.read(job);
      const original =
        todo && reopen.step.status === 'open' ? this.beforeRefusals(todo.id, reopen) : reopen;
      restoreNeoGoalStep(this.db, original, todo, input.now, this.reactiveDb);
    }
    for (const { table, scope } of recorded.changes) this.reactiveDb?.notifyChange(table, scope);
  }

  private beforeRefusals(todoId: string, reopen: GoalStepReopen): GoalStepReopen {
    const prior = this.db
      .prepare(`SELECT json_extract(outcome, '$.reopen') AS snapshot
      FROM work_delivery_inputs
      WHERE todo_id = ? AND json_extract(outcome, '$.notSent') = 1
        AND json_extract(outcome, '$.reopen.step.id') = ?
        AND json_extract(outcome, '$.reopen.revision') <= ?
      ORDER BY json_extract(outcome, '$.reopen.revision') DESC`)
      .all(todoId, reopen.step.id, reopen.step.reportRevision) as { snapshot: string }[];
    let original = reopen;
    for (const row of prior) {
      const previous = JSON.parse(row.snapshot) as GoalStepReopen;
      if (previous.revision !== original.step.reportRevision) break;
      original = previous;
      if (original.step.status === 'settled') break;
    }
    return { ...original, revision: reopen.revision };
  }

  accept(
    input: WorkerInput,
    from: string,
    caller: OperationCaller,
    reopen?: GoalStepReopen
  ): string {
    const id = crypto.randomUUID();
    const now = Date.now();
    const sessions = new NeoTodoSessionRepository(this.db);
    const queued =
      input.ref && input.todoId && !input.continuation && !sessions.readRef(input.todoId)
        ? sessions.queueOn(input.todoId, input.ref, input.message)
        : 'none';
    const ref = queued === 'none' ? input.ref : undefined;
    acceptWorkDeliveryInput.run(
      this.db,
      {
        id,
        todoId: input.todoId ?? null,
        originSessionId: from,
        target: ref ? { verb: 'send', ref } : { verb: 'todo', todoId: input.todoId! },
        notice: input.notice,
        message: input.message,
        now,
      },
      new ChangeRecorder()
    );
    this.db
      .prepare('UPDATE work_delivery_inputs SET deadline_at = ? WHERE id = ?')
      .run(Number.MAX_SAFE_INTEGER, id);
    new JobQueueRepository(this.db).enqueue({
      queue: 'worker_input',
      payload: {
        inputId: id,
        ...(reopen ? { reopen } : {}),
        from,
        caller,
        sessionId: neoWorkerKey(ref) ?? `todo:${input.todoId}`,
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        ...(input.continuation || queued === 'instruction' ? { continuation: true } : {}),
        ...(queued === 'message' ? { initial: true } : {}),
      },
    });
    return id;
  }

  private resolveTarget(target: { verb: string; ref?: WorkRef; todoId?: string }): WorkRef | null {
    if (target.verb !== 'todo') return target.ref ?? null;
    const ref = new NeoTodoSessionRepository(this.db).readRef(target.todoId!);
    if (!ref) return null;
    const started = this.db
      .prepare(`SELECT 1 FROM work_delivery_inputs WHERE todo_id = ?
      AND json_extract(outcome, '$.ref.adapter') = ? AND json_extract(outcome, '$.ref.id') = ?
      AND json_extract(outcome, '$.ref.daemon') IS ? LIMIT 1`)
      .get(target.todoId!, ref.adapter, ref.id, ref.daemon ?? null);
    return started ? ref : null;
  }

  waitProbeFacts(sourceId: string) {
    const todo = new NeoAskTodoRepository(this.db).getTodo(waitProbeTodoId(sourceId));
    const queued = !!this.db
      .prepare(`SELECT 1 FROM job_queue
        WHERE queue = 'worker_input' AND status IN ('pending', 'processing')
        AND json_extract(payload, '$.caller.waitProbe.sourceId') = ? LIMIT 1`)
      .get(sourceId);
    return { todo, queued };
  }

  wakeGoalInputs(goalId: string): void {
    resumeGoalInputs(this.db, goalId);
  }

  read(job: Job) {
    const payload = job.payload as WorkerInputPayload;
    const row = this.db
      .prepare(
        'SELECT message, target, todo_id AS todoId, outcome, accepted_at AS acceptedAt FROM work_delivery_inputs WHERE id = ?'
      )
      .get(payload.inputId) as {
      message: string;
      acceptedAt: number;
      target: string;
      todoId: string | null;
      outcome: string | null;
    };
    const target = JSON.parse(row.target);
    const ref = this.resolveTarget(target);
    const todos = new NeoAskTodoRepository(this.db);
    const todo = row.todoId ? todos.getTodo(row.todoId) : null;
    const probeTodo = payload.caller.waitProbe
      ? todos.getTodo(waitProbeTodoId(payload.caller.waitProbe.sourceId))
      : null;
    const ask = todo ? todos.getMatter(todo.askId) : null;
    const closed =
      !!row.todoId && (!todo || !ask || ask.status !== 'open' || todo.state === 'removed');
    const earlier = this.db
      .prepare(`SELECT i.id, i.target FROM work_delivery_inputs i
      JOIN job_queue j ON json_extract(j.payload, '$.inputId') = i.id
      WHERE j.queue = 'worker_input' AND j.status IN ('pending', 'processing') AND i.outcome IS NULL
      ORDER BY i.accepted_at, i.rowid`)
      .all() as { id: string; target: string }[];
    const first = earlier.findIndex((entry) => {
      const prior = JSON.parse(entry.target);
      const priorRef = this.resolveTarget(prior);
      return neoWorkerKey(priorRef) === neoWorkerKey(ref);
    });
    const head = first < 0 || earlier[first].id === payload.inputId;
    const outcome = row.outcome
      ? (JSON.parse(row.outcome) as ReturnType<typeof readDriverOutcome>)
      : null;
    const initialOutcome =
      payload.initial && ref
        ? (new WorkDeliveryInputRepository(this.db)
            .list(row.todoId!)
            .find(
              (entry) =>
                entry.id !== payload.inputId &&
                entry.observedAt !== null &&
                entry.observedAt >= row.acceptedAt &&
                entry.outcome &&
                'ref' in entry.outcome &&
                neoWorkerKey(entry.outcome.ref) === neoWorkerKey(ref)
            )?.outcome ?? null)
        : null;
    const failure = outcome && 'failure' in outcome ? outcome.failure : null;
    const goal = todo && todos.goalForStep(todo.check);
    const timing = {
      goal,
      ...row,
      pausedMs:
        goal && !ref && !payload.initial ? this.pausedDuringStartup(goal.id, row.acceptedAt) : 0,
    };
    return { ...timing, failure, payload, ref, closed, head, todo, probeTodo, initialOutcome };
  }

  private pausedDuringStartup(goalId: string, acceptedAt: number): number {
    const result = this.db
      .prepare(
        `SELECT COALESCE(SUM(ended - MAX(at, ?)), 0) AS duration FROM (
         SELECT at, json_extract(detail, '$.status') AS status, LEAD(at) OVER (ORDER BY seq) AS ended
         FROM goal_events
         WHERE goal_id = ? AND kind = 'edit' AND json_type(detail, '$.status') IS NOT NULL
       ) WHERE status = 'paused' AND ended > ? AND ended > at`
      )
      .get(acceptedAt, goalId, acceptedAt) as { duration: number };
    return result.duration;
  }

  wait(
    job: Job,
    detail: string | null,
    reported = false,
    delayMs = 60_000,
    busyHyperneoId?: string,
    busyRef?: WorkRef
  ): void {
    const worker = busyHyperneoId ? readHyperneoSession(this.db, busyHyperneoId) : null;
    const justDelivered =
      busyRef &&
      this.db
        .prepare(`SELECT 1 FROM work_delivery_inputs
        WHERE json_extract(outcome, '$.ref.adapter') = ? AND json_extract(outcome, '$.ref.id') = ?
          AND json_extract(outcome, '$.ref.daemon') IS ? AND observed_at >= ? LIMIT 1`)
        .get(
          busyRef.adapter,
          busyRef.id,
          busyRef.daemon ?? null,
          Date.now() - OWN_DELIVERY_WINDOW_MS
        );
    const delay =
      worker && !hyperneoSessionBusy(worker) ? 0 : justDelivered ? OWN_DELIVERY_RETRY_MS : delayMs;
    const waiting = new JobQueueRepository(this.db).requeueWaiting(
      job.id,
      Date.now() + delay,
      job.claimToken!
    );
    if (waiting)
      this.db
        .prepare(`UPDATE job_queue SET error = COALESCE(?, error), payload = CASE WHEN ?
          THEN json_set(payload, '$.waitReported', json('true')) ELSE payload END WHERE id = ?`)
        .run(detail, reported ? 1 : 0, job.id);
  }

  dispatch(job: Job, saved: string | null): boolean | { held: string } | { refused: string } {
    const current = this.read(job);
    if (!current.head || current.closed || !current.ref) return false;
    if (current.goal && current.todo) {
      if (current.goal.status === 'paused') return { held: 'goal_inactive: this goal is paused.' };
      if (current.goal.status !== 'active') return { refused: 'The goal has ended.' };
      const store = new NeoAskTodoRepository(this.db);
      const matter = store.getMatter(current.todo.askId)!;
      const problem = store.stepMandateProblem(current.todo.check, matter, saved);
      if (problem) return { refused: problem };
    }
    const probe = current.payload.caller.waitProbe;
    if (probe && waitProbeExpired(current.probeTodo, probe, Date.now())) return false;
    const changed = this.db
      .prepare(`UPDATE job_queue SET payload = json_set(payload, '$.dispatched', json('true'))
      WHERE id = ? AND status = 'processing' AND json_extract(payload, '$.__claimToken') = ?
        AND COALESCE(json_extract(payload, '$.dispatched'), 0) = 0`)
      .run(job.id, job.claimToken).changes;
    if (!changed) return false;
    this.db
      .prepare('UPDATE work_delivery_inputs SET deadline_at = ? WHERE id = ? AND outcome IS NULL')
      .run(Date.now() + 30_000, job.payload.inputId as string);
    return true;
  }

  recordFailure(
    job: Job,
    outcome: Extract<ReturnType<typeof readDriverOutcome>, { failure: string }> & { notSent?: true }
  ): boolean {
    const current = new JobQueueRepository(this.db).getJob(job.id);
    if (current?.status !== 'processing' || current.claimToken !== job.claimToken) return false;
    if (!this.read(job).outcome)
      this.recordOutcome(job, { id: job.payload.inputId as string, outcome, now: Date.now() });
    return true;
  }

  retireDead(job: Job): void {
    const current = new JobQueueRepository(this.db).getJob(job.id);
    if (current?.status !== 'dead') return;
    if (!this.read(current).outcome) {
      const detail = `Worker input delivery failed after infrastructure retries: ${current.error}`;
      this.recordOutcome(current, {
        id: current.payload.inputId as string,
        outcome: {
          failure:
            current.payload.dispatched || current.payload.initial
              ? `This input may not have reached the worker. ${detail}`
              : detail,
          ...(!current.payload.dispatched && !current.payload.initial
            ? { notSent: true as const }
            : {}),
        },
        now: Date.now(),
      });
    }
    this.db
      .prepare(`UPDATE job_queue SET status = 'pending', retry_count = 0, run_at = ?,
      started_at = NULL, heartbeat_at = NULL, completed_at = NULL WHERE id = ? AND status = 'dead'`)
      .run(Date.now(), job.id);
  }

  settle(job: Job, outcome: ReturnType<typeof readDriverOutcome>, sent?: DriverSent | null): void {
    const jobs = new JobQueueRepository(this.db);
    if (!jobs.complete(job.id, {}, job.claimToken!)) return;
    if (!this.read(job).outcome)
      this.recordOutcome(job, { id: job.payload.inputId as string, outcome, now: Date.now() });
    if ('ref' in outcome) wakeNextInput(this.db, job.payload.sessionId as string);
    if (job.payload.continuation && 'ref' in outcome && !outcome.delivery?.unconfirmed) {
      new NeoTodoSessionRepository(this.db).completeFollowUp(
        this.read(job).todoId!,
        outcome,
        sent ?? null,
        Date.now()
      );
    }
  }
}

export const workerInputWrites = defineRepositoryOp(
  'work.workerInput.write',
  'write',
  WorkerInputJobs,
  ['accept', 'wakeGoalInputs', 'wait', 'dispatch', 'recordFailure', 'retireDead', 'settle']
);

export const workerInputReads = defineRepositoryOp(
  'work.workerInput.read',
  'read',
  WorkerInputJobs,
  ['read', 'waitProbeFacts']
);
