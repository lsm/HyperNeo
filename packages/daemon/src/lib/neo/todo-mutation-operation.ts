import superpipe, { type PipelineAPI, type SuperPipeFactory } from 'superpipe';
import { neoToolDescription } from '@hyperneo/prompts';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { ArtifactRef } from '@hyperneo/shared/types/artifact-file';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import type { RunDbOp } from '../../storage/db-gateway/db-op.ts';
import { neoTodoSessionReads } from '../../storage/repositories/neo-todo-session-repository.ts';
import { neoTodoMutationReads } from '../../storage/repositories/neo-todo-mutation-planning.ts';
import { neoTodoMutations } from '../../storage/repositories/neo-todo-mutation-commit.ts';
import {
  neoTodoReads,
  type NeoTodoPatch,
} from '../../storage/repositories/neo-ask-todo-repository.ts';
import {
  defineOperation,
  type OperationCaller,
  type OperationDefinition,
} from '../operations/registry.ts';
import type { ArtifactRefReader } from '../artifacts/read-operations.ts';
import type { AdapterIdentity } from '../drivers/types.ts';
import { canonicalNeoTarget, neoTargetIdentityRefusal } from './driver-work.ts';
import type { NeoPack, NeoTodoCheckResult } from './pack-contract.ts';
import { neoTodoRouting } from './pack-selection.ts';
import { getDataDir } from '../data-dir.ts';
import { planDesktopTodoTarget } from './todo-add-operation.ts';
import { isNeoHelper } from './session-policy.ts';
import { neoEvidencePathRefusal } from './core-todo-checks.ts';
import {
  type NeoWorkerFolder,
  readNeoTodoCompletion,
  readNeoTodoDraftCheck,
  requireNeoTodoCheckUnmet,
  requireNeoTodoMayFinish,
} from './todo-completion.ts';
import {
  NeoTodoDoneInput,
  TodoResult,
  type NeoTodoControls,
  type WriteNeoTodoPause,
} from './todo-operations.ts';

type Input = Parameters<InstanceType<typeof neoTodoMutationReads.Repository>['plan']>[0];
type Plan = { todo: NeoTodo; patch: NeoTodoPatch; records?: string[] };
type Result = ReturnType<typeof neoTodoMutations.run>;
type Receipt = Extract<Result, { ok: true }>;
type Routing = ReturnType<typeof neoTodoRouting>;
interface Dependencies {
  gateway: DbGateway;
  write: RunDbOp;
  packs(): readonly NeoPack[];
  enabledPacks?: NeoTodoControls['enabledPacks'];
  artifact: ArtifactRefReader;
  userFolder: string;
  stop(todo: NeoTodo): Promise<string | null>;
  resolveTarget: NeoTodoControls['resolveTarget'];
  identity?(adapter: string, daemon?: string): Promise<AdapterIdentity | undefined>;
  desktopModels?: NeoTodoControls['desktopModels'];
  readFolder?(todo: NeoTodo): Promise<NeoWorkerFolder | null>;
  tellLeftovers?(todo: NeoTodo, message: string): Promise<void>;
  advance(): Promise<unknown>;
  askDoer?(todoId: string): Promise<void>;
  changed(): void;
  project<T extends NeoTodo>(todos: readonly T[]): Promise<T[]>;
}
const HELPER_NEEDS_CHECK =
  'helper_needs_check: only Neo may finish a todo with no check. Pass it on with neo.helper.report, outcome needs_neo.';
const kinds = new Map<string, Input['kind']>([
  ['neo.todo.edit', 'edit'],
  ['neo.todo.remove', 'remove'],
]);

async function presentMutation(deps: Dependencies, result: Result): Promise<Result> {
  if (!result.ok) return result;
  const [todo] = await deps.project([result.todo]);
  return {
    ok: true,
    todo,
    ...(result.records ? { records: result.records } : {}),
  };
}

function buildTodoMutation(deps: Dependencies, pipeline: ReturnType<SuperPipeFactory>) {
  return (pipeline as PipelineAPI)
    .input(['request', 'caller'])
    .pipe(
      async (request: Input) => {
        if (request.kind !== 'edit' || !request.target) return { value: request };
        const { todo, target: saved } = await deps.gateway.call(
          neoTodoSessionReads,
          'queuedTarget',
          request.todoId
        );
        if (todo?.desktopApps?.length) {
          const desktopModels = deps.desktopModels?.() ?? [];
          const target = planDesktopTodoTarget(request.target, desktopModels);
          return 'reason' in target ? target : { value: { ...request, target: target.value } };
        }
        if (
          todo &&
          todo.state !== 'removed' &&
          saved?.verb === 'start' &&
          request.target.verb === 'start'
        ) {
          const { adapter, provider, model, effort } = request.target;
          request = { ...request, target: { ...saved, adapter, provider, model, effort } };
        }
        const resolved =
          request.target?.verb === 'send' ? await deps.resolveTarget(request.target.ref) : null;
        if (resolved && 'reason' in resolved) return { reason: resolved.reason };
        const edited =
          resolved && request.target?.verb === 'send'
            ? {
                ...request,
                target: { ...request.target, ref: resolved.value },
                workerRemotes: resolved.workerRemotes,
              }
            : request;
        const target = canonicalNeoTarget(edited.target);
        if ('reason' in target) return { reason: { ok: false as const, reason: target.reason } };
        const refused =
          deps.identity && (await neoTargetIdentityRefusal(target.value, deps.identity));
        return refused
          ? { reason: { ok: false as const, reason: refused } }
          : { value: { ...edited, target: target.value } };
      },
      'request',
      'result:outcome'
    )
    .pipe(
      async (request: Input) => {
        if (request.kind !== 'done') return request;
        const todo = await deps.gateway.call(neoTodoReads, 'getTodo', request.todoId);
        if (!todo?.plan || !['todo', 'doing', 'blocked'].includes(todo.state)) return request;
        const pack = deps.packs().find((entry) => entry.id === todo.check?.pack);
        return pack && pack.readFacts && pack.judge
          ? {
              ...request,
              judged: {
                check: todo.check,
                judgement: pack.judge(todo, await pack.readFacts(todo)),
              },
            }
          : request;
      },
      'outcome',
      'input'
    )
    .pipe(
      (input: Input, caller: OperationCaller) =>
        input.kind === 'edit'
          ? (input.artifacts ?? []).map((ref) => deps.artifact(ref.artifactId, caller))
          : [],
      ['input', 'caller'],
      'registered'
    )
    .pipe(
      async (input: Input, registered: readonly (ArtifactRef | null)[]) => {
        const plan = await deps.gateway.call(
          neoTodoMutationReads,
          'plan',
          input,
          Date.now(),
          registered
        );
        return 'patch' in plan ? { value: plan } : { reason: await presentMutation(deps, plan) };
      },
      ['input', 'registered'],
      'result:outcome'
    )
    .pipe(
      async (plan: Plan, input: Input) => {
        if (input.kind !== 'edit' || !input.check) return { value: plan };
        const current = await deps.gateway.call(neoTodoReads, 'getTodo', input.todoId);
        const reason = neoEvidencePathRefusal(input.check, current?.check, getDataDir());
        return reason ? { reason: { ok: false as const, reason } } : { value: plan };
      },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      (plan: Plan, input: Input) =>
        input.kind === 'edit' && (input.check || input.addUrls)
          ? readNeoTodoDraftCheck(deps.packs(), plan.todo)
          : null,
      ['outcome', 'input'],
      'held'
    )
    .pipe(
      (plan: Plan, held: NeoTodoCheckResult | null, input: Input) =>
        input.kind === 'edit' &&
        input.addUrls &&
        !input.check &&
        plan.patch.check &&
        held?.canPinPlanUrl &&
        ['todo', 'doing', 'blocked'].includes(plan.todo.state)
          ? { value: plan }
          : requireNeoTodoCheckUnmet(plan, held, plan.todo.startedAt),
      ['outcome', 'held', 'input'],
      'result:outcome'
    )
    .pipe(
      (plan: Plan, input: Input) =>
        plan.patch.state === 'done' && (input.kind !== 'done' || plan.todo.check)
          ? readNeoTodoCompletion(deps.packs(), plan.todo)
          : null,
      ['outcome', 'input'],
      'completion'
    )
    .pipe(
      (
        plan: Plan,
        input: Input,
        completion: NeoTodoCheckResult | null,
        caller: OperationCaller
      ) => {
        if (input.kind !== 'done') return { value: plan };
        if (!plan.todo.check)
          return isNeoHelper(caller)
            ? { reason: { ok: false as const, reason: HELPER_NEEDS_CHECK } }
            : { value: plan };
        const checked = requireNeoTodoMayFinish(plan, completion);
        if ('reason' in checked) return checked;
        const reason = checked.value.patch.blockedReason;
        return reason ? { reason: { ok: false as const, reason } } : { value: checked.value };
      },
      ['outcome', 'input', 'completion', 'caller'],
      'result:outcome'
    )
    .pipe(
      async (plan: Plan, input: Input) => {
        const shouldStop =
          input.kind !== 'edit' ||
          ((input.hold ?? input.wait) != null && plan.todo.startedAt !== null);
        const failure = shouldStop ? await deps.stop(plan.todo) : null;
        return failure
          ? {
              reason: {
                ok: false as const,
                reason: `${failure}; the todo is unchanged, its session may still run.`,
              },
            }
          : { value: plan };
      },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      (plan: Plan) => (plan.patch.state === 'done' ? deps.readFolder?.(plan.todo) : null),
      'outcome',
      'folder'
    )
    .pipe(
      (plan: Plan, input: Input) =>
        input.kind === 'edit' && input.target && !plan.todo.desktopApps?.length
          ? neoTodoRouting(deps.enabledPacks?.() ?? [], {
              rankingId: input.rankingId,
              draft: plan.todo,
              target: input.target,
            })
          : null,
      ['outcome', 'input'],
      'routing'
    )
    .pipe(
      (
        input: Input,
        plan: Plan,
        completion: NeoTodoCheckResult | null,
        registered: readonly (ArtifactRef | null)[],
        folder: NeoWorkerFolder | null,
        routing: Routing
      ) =>
        deps.write(neoTodoMutations, {
          routing,
          input,
          checked: { check: plan.todo.check, result: completion },
          holdStartedAt:
            input.kind === 'edit' && (input.hold ?? input.wait) != null
              ? plan.todo.startedAt
              : undefined,
          now: Date.now(),
          registered,
          folder,
        }),
      ['input', 'outcome', 'completion', 'registered', 'folder', 'routing'],
      'outcome'
    )
    .pipe(
      async (result: Result, input: Input) => {
        if (!result.ok && result.reason.startsWith('remaining_unreported:'))
          await deps.askDoer?.(input.todoId);
        return result;
      },
      ['outcome', 'input'],
      'outcome'
    )
    .pipe(
      (result: Result, input: Input) =>
        result.ok
          ? { value: result }
          : {
              reason:
                input.kind === 'done' && result.reason.startsWith('card_unanswered:')
                  ? {
                      ...result,
                      reason: `${result.reason} Its session may have stopped; the todo is unchanged.`,
                    }
                  : result,
            },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      async (receipt: Receipt) => {
        if (receipt.leftovers) await deps.tellLeftovers?.(receipt.todo, receipt.leftovers);
        return receipt;
      },
      'outcome',
      'outcome'
    )
    .pipe(
      async (receipt: Receipt, input: Input) => {
        if ('startNext' in receipt) {
          deps.changed();
          if (receipt.startNext || (input.kind === 'edit' && input.instruction)) {
            await deps.advance();
            receipt = {
              ...receipt,
              todo:
                (await deps.gateway.call(neoTodoReads, 'getTodo', receipt.todo.id)) ?? receipt.todo,
            };
          }
        }
        return receipt;
      },
      ['outcome', 'input'],
      'outcome'
    )
    .pipe((result: Result) => presentMutation(deps, result), 'outcome', 'outcome')
    .endAsync('outcome') as (input: Input, caller: OperationCaller) => Promise<Result>;
}

export function wireNeoTodoMutations(
  createDefinitions: (writePause: WriteNeoTodoPause) => readonly OperationDefinition[],
  deps: Dependencies
): OperationDefinition[] {
  const mutate = buildTodoMutation(deps, superpipe({})('neo.todo.mutate-through-writer'));
  const done = buildTodoMutation(deps, superpipe({})('neo.todo.done'));
  const definitions = createDefinitions((request, caller) =>
    mutate({ ...request, kind: 'edit' }, caller)
  );
  const operations = definitions.map<OperationDefinition>((entry) => {
    const kind = kinds.get(entry.name);
    return kind
      ? {
          ...entry,
          execute: (input, caller) => mutate({ ...(input as object), kind } as Input, caller),
        }
      : entry;
  });
  return [
    ...operations,
    defineOperation({
      name: 'neo.todo.done',
      description: neoToolDescription('neo.todo.done'),
      inputSchema: NeoTodoDoneInput,
      resultSchema: TodoResult,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: (input, caller) => done({ ...input, kind: 'done' }, caller),
    }),
  ];
}
