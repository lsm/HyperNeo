import {
  type ScheduledTodoClaim,
  scheduledMatterId,
  scheduledTodoId,
} from '../../lib/scheduler/scheduled-task.ts';
import { SessionScheduleRunWriter } from './session-schedule-run-write.ts';
import { neoSourcePlanRefusal } from '../../lib/neo/source-plan.ts';
import type { NeoAsk, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import { neoEvidencePathRefusal } from '../../lib/neo/core-todo-checks.ts';
import { getDataDir } from '../../lib/data-dir.ts';
import { neoTodoRepository, type NeoRoutingRefusal } from '../../lib/neo/pack-contract.ts';
import { planNeoRoutingRefusal } from '../../lib/neo/todo-state.ts';
import { neoTodoPolicies } from '../../lib/neo/packs/todo-policies.ts';
import {
  neoTodoAfterRefusal,
  neoTodoDependencyRefusal,
  planNeoTodoDependencies,
} from '../../lib/neo/todo-dependencies.ts';
import { requireNeoTodoAddAsk } from '../../lib/neo/proposal.ts';
import {
  type ResolvedNeoTodoDraft,
  neoTodoBindRefusal,
  neoTodoPlaceRefusal,
  neoTodoReaddRecords,
  planNeoTodoDraft,
  recordNeoTodoTarget,
} from '../../lib/neo/todo-operations.ts';
import { type ChangeRecorder, defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoAskTodoRepository } from './neo-ask-todo-repository.ts';
import type { NeoTodoPlacementWrite } from './neo-todo-placement.ts';
import { NeoTodoSessionRepository } from './neo-todo-session-repository.ts';

type Input = ({ askId: string; goal?: string } | { placement: NeoTodoPlacementWrite }) & {
  saved?: string | null;
  scheduledTodo?: ScheduledTodoClaim;
  routingRefusal?: NeoRoutingRefusal;
  todoId: string;
  draft: ResolvedNeoTodoDraft;
  now: number;
  userFolder?: string;
};
type Receipt =
  { ok: false; reason: string } | { ok: true; todo?: NeoTodo; start?: string; records?: string[] };
type Plan = {
  ask: NeoAsk;
  opens: boolean;
  repo: string | null;
  draft: Input['draft'] & { doneWhen: string; records?: string[] };
  dependsOn: string[];
};

const add = (superpipe({})('neo.todo.commit-add') as PipelineAPI)
  .input(['db', 'input', 'changes'])
  .pipe(
    (db: Database, changes: ChangeRecorder) =>
      new NeoAskTodoRepository(
        db,
        () => {
          changes.notifyChange('neo_matters');
          changes.notifyChange('neo_todos');
        },
        undefined,
        () => changes.notifyChange('neo_questions'),
        changes
      ),
    ['db', 'changes'],
    'store'
  )
  .pipe(
    (db: Database, input: Input, changes: ChangeRecorder) => {
      if (!input.scheduledTodo) return { value: { input } };
      const writer = new SessionScheduleRunWriter(db, changes);
      const task = writer.checkTask(input.scheduledTodo, input.now);
      if ('outcome' in task) return { reason: { ok: false, reason: task.outcome } };
      if (!('askId' in input) || input.askId !== scheduledMatterId(task.schedule.id))
        return { reason: { ok: false, reason: 'target_gone' } };
      return {
        value: {
          input: { ...input, todoId: scheduledTodoId(task.schedule.id, task.dueAt) },
          task: { writer, schedule: task.schedule },
        },
      };
    },
    ['db', 'input', 'changes'],
    'result:outcome'
  )
  .pipe((occurrence: { input: Input }) => occurrence, 'outcome', 'occurrence')
  .pipe((occurrence: { input: Input }) => occurrence.input, 'occurrence', 'input')
  .pipe(
    (
      db: Database,
      store: NeoAskTodoRepository,
      input: Input
    ): { value: Plan } | { reason: Receipt } => {
      const policies = neoTodoPolicies(db);
      const placed =
        'placement' in input ? store.placeTodo(input.placement, policies, input.now) : null;
      if (placed && 'reason' in placed) return placed;
      const open = placed
        ? { value: placed.value.ask }
        : requireNeoTodoAddAsk(store.getMatter('askId' in input ? input.askId : undefined));
      if ('reason' in open) return open;
      const ask = open.value;
      const taken = 'goal' in input && input.goal && store.matterGoalRefusal(ask.id, input.goal);
      if (taken) return { reason: { ok: false, reason: taken } };
      const planned = planNeoTodoDraft(
        placed ? { ...input.draft, after: placed.value.after } : input.draft,
        policies
      );
      if ('reason' in planned) return planned;
      const draft = planned.value;
      const scope = { ask, workerRemotes: input.draft.workerRemotes };
      const repo = neoTodoRepository(draft, policies, scope);
      const placeless = neoTodoPlaceRefusal(draft, policies, scope);
      if (placeless) return { reason: { ok: false, reason: placeless } };
      const misplaced = neoEvidencePathRefusal(input.draft.check, null, getDataDir());
      if (misplaced) return { reason: { ok: false, reason: misplaced } };
      const peers = store.listTodos(ask.id);
      const accepted = planNeoTodoDraft(draft, policies, peers);
      if ('reason' in accepted) return accepted;
      const records = [...(accepted.value.records ?? []), ...neoTodoReaddRecords(draft, peers)];
      return {
        value: {
          ask,
          opens: placed?.value.opens ?? false,
          repo,
          draft: { ...accepted.value, records },
          dependsOn: [],
        },
      };
    },
    ['db', 'store', 'input'],
    'result:outcome'
  )
  .pipe(
    (
      store: NeoAskTodoRepository,
      input: Input,
      plan: Plan
    ): { value: Plan } | { reason: Receipt } => {
      const family = store.listFamilyTodos(plan.ask.id);
      const refused = neoTodoAfterRefusal(family, null, plan.draft.after);
      if (refused) return { reason: { ok: false, reason: refused } };
      const dependsOn = planNeoTodoDependencies(family, input.todoId, plan.draft.after.map(String));
      if (typeof dependsOn === 'string')
        return { reason: { ok: false, reason: neoTodoDependencyRefusal(dependsOn) } };
      const unplanned = neoSourcePlanRefusal(plan.ask, [
        ...store.listTodos(plan.ask.id),
        { id: input.todoId, state: 'todo', dependsOn, plan: plan.draft.plan },
      ]);
      if (unplanned) return { reason: { ok: false, reason: unplanned } };
      const frozen = store.planFreeze(family, [
        ...family,
        { ...plan.draft, id: input.todoId, state: 'todo', dependsOn },
      ]);
      if (frozen) return { reason: { ok: false, reason: frozen } };
      const unfinished = neoTodoBindRefusal(plan.draft.target, family, dependsOn);
      return unfinished
        ? { reason: { ok: false, reason: unfinished } }
        : { value: { ...plan, dependsOn } };
    },
    ['store', 'input', 'outcome'],
    'result:outcome'
  )
  .pipe(
    (
      db: Database,
      store: NeoAskTodoRepository,
      input: Input,
      plan: Plan,
      changes: ChangeRecorder,
      {
        task,
      }: {
        task?: {
          writer: SessionScheduleRunWriter;
          schedule: Parameters<SessionScheduleRunWriter['finish']>[0]['schedule'];
        };
      }
    ): Receipt => {
      const { draft } = plan;
      if (plan.opens) store.openMatter(plan.ask);
      if ('goal' in input && input.goal)
        store.commitMatterEdit(plan.ask.id, plan.ask.sessionId, 'done_when', input.goal, input.now);
      const inserted = store.addTodo(
        input.todoId,
        plan.ask.id,
        { ...draft, dependsOn: plan.dependsOn, approvedAt: input.now },
        input.now,
        plan.repo
      );
      const sessions = new NeoTodoSessionRepository(db);
      const targeted = draft.target
        ? recordNeoTodoTarget(store, sessions, inserted, draft.target, input.now)
        : inserted;
      const todo = input.routingRefusal
        ? (store.commitState(
            targeted.id,
            planNeoRoutingRefusal(input.routingRefusal, input.now),
            input.now,
            { state: 'no_opinion' }
          ).todo ?? targeted)
        : targeted;
      if (draft.target) changes.notifyChange('neo_todo_sessions');
      if (
        task &&
        !task.writer.finish({
          schedule: task.schedule,
          outcome: 'fired',
          messageId: todo.id,
          now: input.now,
        })
      )
        throw new Error('Scheduled occurrence lost its claim');
      return {
        ok: true,
        todo,
        ...(draft.target && draft.target.verb !== 'bind' && !input.routingRefusal
          ? { start: todo.id }
          : {}),
        ...(draft.records?.length ? { records: draft.records } : {}),
      };
    },
    ['db', 'store', 'input', 'outcome', 'changes', 'occurrence'],
    'outcome'
  )
  .end('outcome') as (db: Database, input: Input, changes: ChangeRecorder) => Receipt;

export const neoTodoAddWrites = defineDbOp({ name: 'neo.todoAddWrites', mode: 'write', run: add });
