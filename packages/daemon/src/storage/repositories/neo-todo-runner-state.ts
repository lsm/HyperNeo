import type { GoalStepReopen } from './goal-step-worker.ts';
import {
  type GoalStepReopenResult,
  reopenNeoGoalStep,
  restoreNeoGoalStep,
} from '../../lib/neo/goal-sink.ts';
import { type NeoWorkerBlocker, recordWorkerBlocker } from '../../lib/neo/worker-blocker.ts';
import type { WorkRef } from '../../lib/drivers/types.ts';
import { type RecoveredStart, recoverNeoTodoStart } from './neo-todo-start-recovery.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoAsk, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoDriverTarget } from '../../lib/neo/driver-work.ts';
import type { NeoTodoJudgement } from '../../lib/neo/pack-contract.ts';
import { requireNeoTodoStartable } from '../../lib/neo/todo-runner.ts';
import { neoTodoStartRefusal, neoTodoStartRouting } from '../../lib/neo/todo-start-gate.ts';
import { neoPlanCompletion, type PlanFacts } from '../../lib/neo/todo-follow-up.ts';
import { type NeoWorkerFolder, sameNeoTodoCheck } from '../../lib/neo/todo-completion.ts';
import { neoDoneByDoer, type NeoDoerDecision } from '../../lib/neo/todo-remaining.ts';
import { neoPlanCheckReads } from './neo-plan-check-worker.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import { NeoAskTodoRepository, type NeoTodoPatch } from './neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from './neo-todo-session-repository.ts';

type Doers = InstanceType<typeof neoPlanCheckReads.Repository>;
type State = {
  todo: NeoTodo | null;
  startNext: string | null;
  leftovers?: string;
  records?: string[];
  remaining?: Extract<NeoDoerDecision, { asked: unknown }>;
};
type Start = {
  todo: NeoTodo;
  ask: NeoAsk;
  target: Extract<NeoDriverTarget, { verb: 'start' | 'send' }>;
};
export type StartPromotion = {
  routing: Record<string, unknown>;
  target: Extract<NeoDriverTarget, { verb: 'start' }>;
};
type Claim =
  | { ok: false; reason: string }
  | ({ ok: true; todo: NeoTodo; records?: string[] } & Partial<Start>);

const recompute = (superpipe({})('neo.todo.runner-state') as PipelineAPI)
  .input(['store', 'doers', 'id', 'check', 'change', 'now', 'judgement', 'folder', 'readAt'])
  .pipe((store: NeoAskTodoRepository, id: string) => store.getTodo(id), ['store', 'id'], 'current')
  .pipe(
    (todo: NeoTodo | null, folder: NeoWorkerFolder | null, readAt: number | null) =>
      todo && folder && readAt !== null && todo.updatedAt !== readAt
        ? {
            reason: {
              todo,
              startNext: null,
              records: [
                'todo_changed: it changed while its folder was read; no state was changed.',
              ],
            },
          }
        : { value: todo },
    ['current', 'folder', 'readAt'],
    'result:outcome'
  )
  .pipe(
    (todo: NeoTodo | null, check: NeoTodo['check'], judgement: NeoTodoJudgement) =>
      todo && judgement.state !== 'no_opinion' && !sameNeoTodoCheck({ ...todo, check }, todo)
        ? {
            reason: {
              todo,
              startNext: null,
              records: ['todo_changed: completion check changed; no state was changed.'],
            },
          }
        : { value: todo },
    ['current', 'check', 'judgement'],
    'result:outcome'
  )
  .pipe(
    (
      store: NeoAskTodoRepository,
      todo: NeoTodo | null,
      change: NeoTodoPatch,
      judgement: NeoTodoJudgement
    ) =>
      todo?.plan && (change.state === 'done' || judgement.state === 'done')
        ? store.planFacts(todo, store.listQuestions(todo.askId))
        : null,
    ['store', 'outcome', 'change', 'judgement'],
    'planFacts'
  )
  .pipe(neoPlanCompletion, ['planFacts', 'judgement'], 'planCompletion')
  .pipe(
    (
      store: NeoAskTodoRepository,
      todo: NeoTodo,
      now: number,
      completion: ReturnType<typeof neoPlanCompletion>
    ) =>
      completion.failed
        ? {
            reason: store.commitState(todo.id, {}, now, {
              state: 'failed',
              reason: completion.reason,
            }),
          }
        : { value: todo },
    ['store', 'outcome', 'now', 'planCompletion'],
    'result:outcome'
  )
  .pipe(
    (
      doers: Doers,
      todo: NeoTodo | null,
      change: NeoTodoPatch,
      judgement: NeoTodoJudgement,
      plan: PlanFacts | null
    ) => {
      const signedMerge =
        plan?.managed && judgement.state === 'done' && judgement.completesStandalonePlan;
      const facts =
        todo && !signedMerge && (change.state === 'done' || judgement.state === 'done')
          ? doers.remaining(todo.id)
          : null;
      return todo && facts ? neoDoneByDoer({ todo, ...facts }) : { kind: 'done' as const };
    },
    ['doers', 'outcome', 'change', 'judgement', 'planFacts'],
    'byDoer'
  )
  .pipe(
    (
      store: NeoAskTodoRepository,
      doers: Doers,
      todo: NeoTodo,
      byDoer: NeoDoerDecision,
      now: number
    ) => {
      if (byDoer.kind === 'done') return { value: todo };
      if (byDoer.kind === 'unsent') {
        doers.recordAsked(todo.id, undefined);
        const { reason } = byDoer;
        const patch = { state: 'blocked', blockedBy: 'check', blockedReason: reason } as const;
        return {
          reason: store.commitState(todo.id, { ...patch, nextAction: reason }, now, {
            state: 'no_opinion',
          }),
        };
      }
      const records = [
        byDoer.kind === 'wait'
          ? 'remaining_unreported: its doer has not said what remains of its instruction.'
          : `remaining_${byDoer.kind}: its doer is asked what remains of its instruction.`,
      ];
      const remaining = byDoer.kind === 'wait' ? {} : { remaining: byDoer };
      return { reason: { todo, startNext: null, records, ...remaining } };
    },
    ['store', 'doers', 'outcome', 'byDoer', 'now'],
    'result:outcome'
  )
  .pipe(
    (
      store: NeoAskTodoRepository,
      id: string,
      change: NeoTodoPatch,
      now: number,
      judgement: NeoTodoJudgement,
      { reason }: ReturnType<typeof neoPlanCompletion>,
      folder: NeoWorkerFolder | null
    ) => {
      return reason
        ? store.commitState(
            id,
            { state: 'blocked', blockedBy: 'check', blockedReason: reason, nextAction: reason },
            now,
            { state: 'no_opinion' }
          )
        : store.commitState(id, change, now, judgement, true, folder);
    },
    ['store', 'id', 'change', 'now', 'judgement', 'planCompletion', 'folder'],
    'outcome'
  )
  .end('outcome') as (
  store: NeoAskTodoRepository,
  doers: Doers,
  id: string,
  check: NeoTodo['check'],
  change: NeoTodoPatch,
  now: number,
  judgement: NeoTodoJudgement,
  folder: NeoWorkerFolder | null,
  readAt: number | null
) => State;

const claim = (superpipe({})('neo.todo.claim-start-state') as PipelineAPI)
  .input(['store', 'sessions', 'id', 'now', 'trackerHold', 'promotion', 'saved'])
  .pipe(
    (store: NeoAskTodoRepository, sessions: NeoTodoSessionRepository, id: string) => {
      const todo = store.getTodo(id);
      return { todo, ask: todo ? store.getMatter(todo.askId) : null, target: sessions.get(id) };
    },
    ['store', 'sessions', 'id'],
    'facts'
  )
  .pipe(
    (
      store: NeoAskTodoRepository,
      facts: Parameters<typeof requireNeoTodoStartable>[0],
      trackerHold: string | null
    ) => {
      const { todo, ask } = facts;
      const reason =
        todo &&
        ask?.status === 'open' &&
        neoTodoStartRefusal(
          todo,
          store.listFamilyTodos(ask.id),
          store.gateQuestions(ask),
          trackerHold ?? store.goalStepStartHold(todo)
        );
      return reason ? { reason: { ok: false as const, reason } } : requireNeoTodoStartable(facts);
    },
    ['store', 'facts', 'trackerHold'],
    'result:outcome'
  )
  .pipe(
    (
      store: NeoAskTodoRepository,
      sessions: NeoTodoSessionRepository,
      plan: Start,
      now: number,
      promotion: StartPromotion | undefined,
      saved: string | null
    ) => {
      const routing = neoTodoStartRouting(plan.todo);
      if ((promotion && !routing?.harder && !routing?.pending) || (routing?.pending && !promotion))
        return {
          reason: {
            ok: false as const,
            reason: 'placement_changed: the target changed.',
          },
        };
      const problem = store.stepMandateProblem(plan.todo.check, plan.ask, saved);
      if (problem) {
        store.updateTodo(
          plan.todo,
          {
            state: 'blocked',
            blockedBy: 'failure',
            blockedReason:
              'The approved goal limits or completion standard changed before this task could start.',
            nextAction: 'Review the current goal limits and plan a new step.',
          },
          now
        );
        return { reason: { ok: false as const, reason: problem } };
      }
      const todo = store.claimStart(plan.todo, now);
      if (!todo)
        return { reason: { ok: false as const, reason: 'already_started: this todo started.' } };
      if (!promotion) return { value: { ...plan, todo } };
      const named = { ...todo.named, routing: promotion.routing };
      sessions.create(todo.id, promotion.target, true);
      return {
        value: { ...plan, target: promotion.target, todo: store.updateTodo(todo, { named }, now) },
      };
    },
    ['store', 'sessions', 'outcome', 'now', 'promotion', 'saved'],
    'result:outcome'
  )
  .pipe((plan: Start) => ({ ok: true as const, ...plan }), 'outcome', 'outcome')
  .end('outcome') as (
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  id: string,
  now: number,
  trackerHold: string | null,
  promotion?: StartPromotion,
  saved?: string | null
) => Claim;

class NeoTodoRunnerState {
  private readonly store: NeoAskTodoRepository;
  private readonly sessions: NeoTodoSessionRepository;
  private readonly doers: Doers;
  private changed = false;
  constructor(
    private readonly db: Database,
    private readonly changes?: Pick<ReactiveDatabase, 'notifyChange'>
  ) {
    const notify = (table: string) => {
      this.changed = true;
      changes?.notifyChange(table);
    };
    this.store = new NeoAskTodoRepository(
      db,
      () => {
        notify('neo_todos');
        notify('neo_matters');
      },
      undefined,
      () => notify('neo_questions'),
      changes
    );
    this.sessions = new NeoTodoSessionRepository(db, changes);
    this.doers = new neoPlanCheckReads.Repository(db);
  }
  recompute(
    id: string,
    check: NeoTodo['check'],
    change: NeoTodoPatch,
    now: number,
    judgement: NeoTodoJudgement,
    folder: NeoWorkerFolder | null = null,
    readAt: number | null = null
  ) {
    return {
      ...recompute(this.store, this.doers, id, check, change, now, judgement, folder, readAt),
      changed: this.changed,
    };
  }
  claim(
    id: string,
    now: number,
    trackerHold: string | null = null,
    promotion?: StartPromotion,
    saved: string | null = null
  ) {
    return {
      ...claim(this.store, this.sessions, id, now, trackerHold, promotion, saved),
      changed: this.changed,
    };
  }
  blocker(
    todo: NeoTodo,
    ref: WorkRef,
    dispatchId: string,
    turn: { id: string; at: number; message: string },
    now: number,
    blocker: NeoWorkerBlocker
  ) {
    const result = recordWorkerBlocker(
      this.store,
      this.sessions,
      todo,
      ref,
      dispatchId,
      turn,
      now,
      blocker
    );
    return { todo: result, changed: this.changed };
  }
  reopenGoalStep(id: string, saved: string | null): GoalStepReopenResult {
    const todo = this.store.getTodo(id);
    return todo
      ? reopenNeoGoalStep(this.db, todo, this.store, saved, this.changes)
      : { reason: 'not_found: no such todo.' };
  }
  restoreGoalStep(id: string, reopen: GoalStepReopen, now: number) {
    restoreNeoGoalStep(this.db, reopen, this.store.getTodo(id), now, this.changes);
  }
  recover(id: string, claimedAt: number, recovered: RecoveredStart | null, now: number) {
    const recovery =
      recoverNeoTodoStart(this.store, this.sessions, id, claimedAt, recovered, now) ?? null;
    if (recovery) this.changes?.notifyChange('neo_todo_sessions');
    return { recovery, changed: this.changed };
  }
}

export const neoTodoRunnerWrites = defineRepositoryOp(
  'neo.todoRunnerWrites',
  'write',
  NeoTodoRunnerState,
  ['recompute', 'claim', 'recover', 'blocker', 'reopenGoalStep', 'restoreGoalStep']
);
