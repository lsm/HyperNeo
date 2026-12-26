import { neoTodosAfterWrites } from '../../lib/neo/todo-removal.ts';
import type { ArtifactRef } from '@hyperneo/shared/types/artifact-file';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoTodoCheckResult } from '../../lib/neo/pack-contract.ts';
import {
  type NeoWorkerFolder,
  requireNeoTodoMayFinish,
  sameNeoTodoCheck,
} from '../../lib/neo/todo-completion.ts';
import { type ChangeRecorder, defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoAskTodoRepository, type NeoTodoPatch } from './neo-ask-todo-repository.ts';
import { neoTodoMutationReads } from './neo-todo-mutation-planning.ts';
import { queueNeoRequestReply } from '../../lib/neo/request-todo.ts';
import { NeoTodoSessionRepository } from './neo-todo-session-repository.ts';
import { neoDoneByDoer } from '../../lib/neo/todo-remaining.ts';
import { neoPlanCheckReads, neoPlanCheckWrites } from './neo-plan-check-worker.ts';
import { SessionScheduleCreator } from './session-schedule-create-write.ts';

type Planner = InstanceType<typeof neoTodoMutationReads.Repository>;
type Plan = Extract<ReturnType<Planner['plan']>, { patch: NeoTodoPatch }>;
type Input = {
  input: Parameters<Planner['plan']>[0];
  checked?: { check: NeoTodo['check']; result: NeoTodoCheckResult | null };
  folder?: NeoWorkerFolder | null;
  now: number;
  holdStartedAt?: number | null;
  registered?: readonly (ArtifactRef | null)[];
  routing?: Record<string, unknown> | null;
};
type Outcome =
  | { ok: false; reason: string }
  | {
      ok: true;
      todo: NeoTodo;
      records?: string[];
      startNext?: string | null;
      leftovers?: string;
    };

const commit = (superpipe({})('neo.todo.commit-mutation') as PipelineAPI)
  .input(['db', 'args', 'changes'])
  .pipe(
    (db: Database, args: Input) => {
      const plan = new neoTodoMutationReads.Repository(db).plan(
        args.input,
        args.now,
        args.registered ?? []
      );
      return 'patch' in plan ? { value: plan } : { reason: plan };
    },
    ['db', 'args'],
    'result:outcome'
  )
  .pipe(
    (plan: Plan, args: Input) =>
      args.holdStartedAt === undefined || args.holdStartedAt === plan.todo.startedAt
        ? { value: plan }
        : {
            reason: {
              ok: false as const,
              reason: 'todo_changed: the worker changed; retry the hold.',
            },
          },
    ['outcome', 'args'],
    'result:outcome'
  )
  .pipe(
    (plan: Plan, args: Input) =>
      plan.patch.state !== 'done' ||
      !args.checked ||
      sameNeoTodoCheck({ ...plan.todo, check: args.checked.check }, plan.todo)
        ? { value: plan }
        : {
            reason: {
              ok: false as const,
              reason: 'todo_changed: completion check changed; retry with the current check.',
            },
          },
    ['outcome', 'args'],
    'result:outcome'
  )
  .pipe(
    (plan: Plan, args: Input) =>
      args.input.kind === 'done'
        ? { value: plan }
        : requireNeoTodoMayFinish(plan, args.checked?.result ?? null),
    ['outcome', 'args'],
    'result:outcome'
  )
  .pipe(
    (db: Database, plan: Plan, args: Input) => {
      const facts =
        plan.patch.state === 'done'
          ? new neoPlanCheckReads.Repository(db).remaining(plan.todo.id)
          : null;
      const { doneWhen } = plan.linksOnly
        ? new NeoAskTodoRepository(db).getTodo(plan.todo.id)!
        : plan.todo;
      const byDoer = facts && neoDoneByDoer({ todo: { ...plan.todo, doneWhen }, ...facts });
      const closedByHand = args.input.kind === 'done' && args.input.reason;
      if (!byDoer || (closedByHand && byDoer.kind !== 'done')) return { value: plan };
      return byDoer.kind === 'done'
        ? {
            value: byDoer.report
              ? { ...plan, patch: { ...plan.patch, report: byDoer.report } }
              : plan,
          }
        : {
            reason: {
              ok: false as const,
              reason:
                'remaining_unreported: its check passed, but its doer has not said that nothing in its instruction remains; the doer is asked.',
            },
          };
    },
    ['db', 'outcome', 'args'],
    'result:outcome'
  )
  .pipe(
    (plan: Plan, args: Input): Plan => {
      if (args.input.kind !== 'edit' || !args.input.target) return plan;
      const routing = plan.desktopTarget ? null : (args.routing ?? null);
      if (!routing && !plan.todo.named?.routing) return plan;
      const named = Object.fromEntries(
        Object.entries(plan.todo.named ?? {}).filter(([key]) => key !== 'routing')
      );
      return { ...plan, patch: { ...plan.patch, named: routing ? { ...named, routing } : named } };
    },
    ['outcome', 'args'],
    'outcome'
  )
  .pipe(
    (db: Database, changes: ChangeRecorder) =>
      new NeoAskTodoRepository(
        db,
        () => changes.notifyChange('neo_todos'),
        undefined,
        undefined,
        changes
      ),
    ['db', 'changes'],
    'store'
  )
  .pipe(
    (
      db: Database,
      todos: NeoAskTodoRepository,
      plan: Plan,
      args: Input,
      changes: ChangeRecorder
    ): Outcome => {
      const family = todos.listFamilyTodos(plan.todo.askId);
      const frozen = todos.planFreeze(
        family,
        neoTodosAfterWrites(family, [plan, ...(plan.removal?.writes ?? [])])
      );
      if (frozen) return { ok: false, reason: frozen };
      if (plan.linksOnly)
        new neoPlanCheckWrites.Repository(db).keepRemainingAnswer(
          todos.getTodo(plan.todo.id)!,
          plan.patch.doneWhen!
        );
      const committed =
        plan.todo.state === 'removed'
          ? {
              todo: todos.restoreTodo(plan.todo, plan.patch, args.now),
              startNext: null,
              leftovers: undefined,
            }
          : todos.commitState(
              plan.todo.id,
              plan.patch,
              args.now,
              { state: 'no_opinion' },
              true,
              args.folder
            );
      const wait = committed.todo?.wait;
      if (wait?.probe && plan.probeTarget)
        new SessionScheduleCreator(db, changes).create(
          {
            sourceKind: 'wait_probe',
            sourceId: `${plan.todo.id}:${wait.since}`,
            cadence: { kind: 'every', everyMs: wait.probe.every * 60_000 },
            target: plan.probeTarget,
            note: null,
            createdBySession: todos.getMatter(plan.todo.askId)?.sessionId ?? null,
          },
          wait.since
        );
      for (const { todo, patch } of plan.removal?.writes ?? [])
        todos.updateTodo(todo, patch, args.now);
      if (args.input.kind === 'edit' && args.input.target)
        new NeoTodoSessionRepository(db, changes).create(
          plan.todo.id,
          plan.desktopTarget ?? args.input.target,
          plan.desktopTarget !== undefined || plan.todo.state === 'removed'
        );
      if (args.input.kind !== 'edit')
        queueNeoRequestReply(
          db,
          plan.todo,
          committed.todo!,
          args.input.reason,
          todos.getMatter(plan.todo.askId)?.sessionId ?? null
        );
      return {
        ok: true,
        todo: committed.todo!,
        startNext:
          committed.startNext ??
          plan.removal?.writes.find(({ patch }) => patch.state !== 'removed')?.todo.id ??
          null,
        ...(committed.leftovers ? { leftovers: committed.leftovers } : {}),
        ...(plan.records ? { records: plan.records } : {}),
      };
    },
    ['db', 'store', 'outcome', 'args', 'changes'],
    'outcome'
  )
  .end('outcome') as (db: Database, args: Input, changes: ChangeRecorder) => Outcome;

export const neoTodoMutations = defineDbOp({
  name: 'neo.todoMutations',
  mode: 'write',
  run: commit,
});
