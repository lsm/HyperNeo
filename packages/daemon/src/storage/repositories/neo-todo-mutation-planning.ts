import { neoSourcePlanRefusal } from '../../lib/neo/source-plan.ts';
import {
  neoTodoDependencyRefusal,
  planNeoTodoDependencies,
} from '../../lib/neo/todo-dependencies.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { ArtifactRef } from '@hyperneo/shared/types/artifact-file';
import { neoTodoPolicies } from '../../lib/neo/packs/todo-policies.ts';
import { neoPlanCompletion } from '../../lib/neo/todo-follow-up.ts';
import type { NeoTodoJudgement } from '../../lib/neo/pack-contract.ts';
import {
  neoPlanStepLoss,
  neoTodosAfterWrites,
  planNeoTodoRemoval,
} from '../../lib/neo/todo-removal.ts';
import { sameNeoTodoCheck } from '../../lib/neo/todo-completion.ts';
import {
  neoTodoPlaceRefusal,
  planNeoTodoDraft,
  planNeoTodoEdit,
  planNeoTodoDone,
  planNeoTodoRemove,
  requireNeoOpenTodo,
  requireNeoHoldCardClear,
  requireNeoTodoArtifacts,
  requireNeoTodoCardsAnswered,
  type NeoTodoPolicy,
} from '../../lib/neo/todo-operations.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoAskTodoRepository, type NeoTodoPatch } from './neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from './neo-todo-session-repository.ts';
import { waitProbeWorker } from '../../lib/neo/wait-probe.ts';
import type { WorkRef } from '../../lib/drivers/types.ts';
import type { NeoTodoTarget } from '../../lib/neo/driver-work.ts';
import {
  isLocalDesktopStart,
  withoutDesktopWorkerEffort,
} from '../../lib/desktop/worker-profile.ts';

type Input =
  | ({ kind: 'edit'; workerRemotes?: readonly string[] } & Parameters<typeof planNeoTodoEdit>[1])
  | ({
      kind: 'done';
      judged?: { check: NeoTodo['check']; judgement: NeoTodoJudgement };
    } & Parameters<typeof planNeoTodoDone>[1])
  | ({ kind: 'remove' } & Parameters<typeof planNeoTodoRemove>[2]);
type Plan = {
  todo: NeoTodo;
  patch: NeoTodoPatch;
  records?: string[];
  linksOnly?: true;
  removal?: ReturnType<typeof planNeoTodoRemoval<NeoTodo>>;
  probeTarget?: WorkRef;
  desktopTarget?: NeoTodoTarget;
};
type Outcome =
  { ok: false; reason: string } | { ok: true; todo: NeoTodo; todos: NeoTodo[]; records?: string[] };

class NeoTodoMutationPlanner {
  private readonly todos: NeoAskTodoRepository;
  private readonly policies: readonly NeoTodoPolicy[];
  constructor(private readonly db: Database) {
    this.todos = new NeoAskTodoRepository(db);
    this.policies = neoTodoPolicies(db);
  }

  private withCheck(plan: Plan, input: Input) {
    if (input.kind !== 'edit' || (!input.addUrls && !input.check)) return { value: plan };
    const requested = { ...plan.todo, check: input.check ?? plan.todo.check };
    const policy = this.policies.find((pack) => pack.id === requested.check?.pack)?.todos;
    const appended = input.addUrls ? policy?.addUrls?.(requested, input.addUrls) : null;
    const check = appended ?? input.check;
    if (!check)
      return {
        value: {
          ...plan,
          records: [
            `check_urls_unsupported: URLs recorded without changing the check: ${input.addUrls?.join(', ')}`,
          ],
        },
      };
    const accepted = planNeoTodoDraft(
      { ...plan.todo, check, instruction: input.instruction ?? plan.todo.instruction },
      this.policies,
      this.todos.listTodos(plan.todo.askId),
      !!new NeoTodoSessionRepository(this.db).readRef(plan.todo.id)
    );
    if ('reason' in accepted) return accepted;
    const records = [
      ...(accepted.value.records ?? []),
      ...(input.addUrls && !appended
        ? [
            `check_urls_unsupported: URLs recorded without changing the check: ${input.addUrls.join(', ')}`,
          ]
        : []),
    ];
    return {
      value: {
        todo: accepted.value,
        patch: {
          ...plan.patch,
          check,
          doneWhen: accepted.value.doneWhen,
          ...(plan.todo.state === 'done' &&
          !input.done &&
          !sameNeoTodoCheck(plan.todo, { ...plan.todo, check })
            ? {
                state: plan.todo.startedAt === null ? ('todo' as const) : ('doing' as const),
                finishedAt: null,
                reason: null,
              }
            : {}),
        },
        ...(records.length ? { records } : {}),
        ...(appended && !input.check ? { linksOnly: true as const } : {}),
      },
    };
  }

  plan(
    input: Input,
    now: number,
    registered: readonly (ArtifactRef | null)[] = []
  ): ({ ok: true } & Plan) | Outcome {
    const todos = this.todos;
    const execute = (superpipe({})('neo.todo.prepare-mutation') as PipelineAPI)
      .input(['input', 'now', 'registered'])
      .pipe((input: Input) => todos.getTodo(input.todoId), 'input', 'current')
      .pipe(
        (todo: NeoTodo | null) => {
          const ask = todo ? todos.getMatter(todo.askId) : null;
          return todo && ask && ask.status !== 'open'
            ? {
                reason: {
                  ok: true as const,
                  todo,
                  todos: todos.listTodos(ask.id),
                  records: [`ask_settled: this ask is ${ask.status}; no change was made.`],
                },
              }
            : requireNeoOpenTodo(todo, ask);
        },
        'current',
        'result:outcome'
      )
      .pipe(
        (todo: NeoTodo, input: Input) =>
          input.kind === 'edit' && (input.hold ?? input.wait) != null
            ? requireNeoHoldCardClear(todo, input, todos.todoCards(todo))
            : { value: todo },
        ['outcome', 'input'],
        'result:outcome'
      )
      .pipe(
        (todo: NeoTodo, input: Input, now: number) => {
          if (input.kind === 'done') return planNeoTodoDone(todo, input, now);
          if (input.kind === 'remove')
            return planNeoTodoRemove(todo, todos.listTodos(todo.askId), input);
          const sessions = new NeoTodoSessionRepository(this.db);
          const existing =
            input.target && todo.desktopApps?.length && todo.state !== 'removed'
              ? sessions.get(todo.id)
              : null;
          if (
            existing?.verb === 'start' &&
            isLocalDesktopStart(existing) &&
            input.target?.verb === 'start' &&
            isLocalDesktopStart(input.target)
          ) {
            if (todo.state === 'doing' && !sessions.readRef(todo.id))
              return {
                reason: {
                  ok: false as const,
                  reason: 'worker_starting: retry the model edit once the worker starts.',
                },
              };
            const planned = planNeoTodoEdit(todo, { ...input, target: undefined }, now);
            if ('reason' in planned) return planned;
            const { model, provider } = input.target;
            const desktopTarget = withoutDesktopWorkerEffort({ ...existing, model, provider });
            return { value: { ...planned.value, desktopTarget } };
          }
          return planNeoTodoEdit(todo, input, now);
        },
        ['outcome', 'input', 'now'],
        'result:outcome'
      )
      .pipe(requireNeoTodoArtifacts, ['outcome', 'registered'], 'result:outcome')
      .pipe(
        (plan: Plan) => {
          if (!plan.patch.wait?.probe) return { value: plan };
          const ref = new NeoTodoSessionRepository(this.db).readRef(plan.todo.id);
          const probeTarget = waitProbeWorker(plan.todo, ref);
          return probeTarget
            ? { value: { ...plan, probeTarget } }
            : { reason: { ok: false as const, reason: 'probe_unsupported_worker' } };
        },
        'outcome',
        'result:outcome'
      )
      .pipe(
        (plan: Plan, input: Input) => {
          if (input.kind !== 'edit') return { value: plan };
          const draft = {
            ...plan.todo,
            check: input.check ?? plan.todo.check,
            target: plan.desktopTarget ?? input.target,
          };
          const ask = todos.getMatter(plan.todo.askId);
          const placeless = neoTodoPlaceRefusal(draft, this.policies, {
            ask,
            todo: plan.todo,
            edit: true,
            workerRemotes: input.workerRemotes,
          });
          return placeless
            ? { reason: { ok: false as const, reason: placeless } }
            : { value: plan };
        },
        ['outcome', 'input'],
        'result:outcome'
      )
      .pipe(
        (plan: Plan, input: Input) => {
          if (input.kind !== 'edit' || !input.target || plan.desktopTarget) return { value: plan };
          const session = new NeoTodoSessionRepository(this.db)
            .readMany([plan.todo.id])
            .get(plan.todo.id);
          const replaceStart = session?.target?.verb === 'start' && input.target.verb === 'start';
          return session?.ref || (plan.todo.state !== 'removed' && session?.target && !replaceStart)
            ? {
                reason: {
                  ok: false as const,
                  reason:
                    'has_work: this todo already has a worker target; it cannot be given new work.',
                },
              }
            : { value: plan };
        },
        ['outcome', 'input'],
        'result:outcome'
      )
      .pipe(
        (plan: Plan) => {
          const after = plan.patch.dependsOn;
          if (!after) return { value: plan };
          const family = todos.listFamilyTodos(plan.todo.askId);
          const dependsOn = planNeoTodoDependencies(family, plan.todo.id, after);
          return typeof dependsOn === 'string'
            ? { reason: { ok: false as const, reason: neoTodoDependencyRefusal(dependsOn) } }
            : { value: { ...plan, patch: { ...plan.patch, dependsOn } } };
        },
        'outcome',
        'result:outcome'
      )
      .pipe(
        (plan: Plan, input: Input) => this.withCheck(plan, input),
        ['outcome', 'input'],
        'result:outcome'
      )
      .pipe(
        (plan: Plan, input: Input, now: number) => {
          const { todo, patch } = plan;
          if (patch.state !== 'done' && patch.state !== 'removed' && !patch.dependsOn)
            return { value: plan };
          const family = todos.listFamilyTodos(todo.askId);
          const removal =
            input.kind === 'remove'
              ? planNeoTodoRemoval(todo, family, { ...input, replacedBy: patch.replacedBy }, now)
              : undefined;
          const judged = input.kind === 'done' ? input.judged : undefined;
          if (judged && !sameNeoTodoCheck({ ...todo, check: judged.check }, todo))
            return {
              reason: {
                ok: false as const,
                reason: 'todo_changed: completion check changed; retry with the current check.',
              },
            };
          const { reason = null } =
            patch.state === 'done' && todo.plan
              ? neoPlanCompletion(
                  todos.planFacts(todo, todos.listQuestions(todo.askId), family),
                  judged?.judgement ?? { state: 'no_opinion' }
                )
              : {};
          const writes = [{ todo, patch }, ...(removal?.writes ?? [])];
          const refused =
            reason ??
            (removal || patch.dependsOn
              ? (neoPlanStepLoss(
                  family,
                  writes,
                  todos.listQuestionsForMatters([...new Set(family.map(({ askId }) => askId))])
                ) ??
                neoSourcePlanRefusal(
                  todos.getMatter(todo.askId) ?? {},
                  neoTodosAfterWrites(family, writes).filter((row) => row.askId === todo.askId)
                ))
              : null);
          return refused
            ? { reason: { ok: false as const, reason: refused } }
            : { value: { ...plan, removal } };
        },
        ['outcome', 'input', 'now'],
        'result:outcome'
      )
      .pipe(
        (plan: Plan) => requireNeoTodoCardsAnswered(plan, todos.listQuestions(plan.todo.askId)),
        'outcome',
        'result:outcome'
      )
      .pipe((plan: Plan) => ({ ok: true as const, ...plan }), 'outcome', 'outcome')
      .end('outcome') as NeoTodoMutationPlanner['plan'];
    return execute(input, now, registered);
  }
}

export const neoTodoMutationReads = defineRepositoryOp(
  'neo.todoMutationReads',
  'read',
  NeoTodoMutationPlanner,
  ['plan']
);
