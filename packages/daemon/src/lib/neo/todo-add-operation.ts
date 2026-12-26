import type { ScheduledTodoClaim } from '../scheduler/scheduled-task.ts';
import { proposalQuestionId, requireAcceptedAsk, requireNeoTodoAddAsk } from './proposal.ts';
import type { NeoAsk, NeoDesktopApp, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { type DesktopAppName, resolveDesktopApps } from '../desktop/app-scope.ts';
import { isLocalDesktopStart, withoutDesktopWorkerEffort } from '../desktop/worker-profile.ts';
import type { FallbackModelEntry } from '@hyperneo/shared';
import { pickDesktopEntry } from '../session/desktop-model-chain.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { z } from 'zod';
import type { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';
import type { NeoTodoPlacementWrite } from '../../storage/repositories/neo-todo-placement.ts';
import type { NeoTodoSessionRepository } from '../../storage/repositories/neo-todo-session-repository.ts';
import type { OperationCaller, OperationDefinition } from '../operations/registry.ts';
import { neoUserFolder } from './folder.ts';
import {
  type NeoInputBinding,
  type NeoInputReads,
  NEO_INPUT_REQUIRED,
  resolveNeoInputMatter,
} from './input-matter.ts';
import {
  neoTodoRepository,
  type NeoPack,
  type NeoRoutingRefusal,
  type NeoTodoCheckResult,
} from './pack-contract.ts';
import { neoTodoRouting } from './pack-selection.ts';
import { readNeoTodoDraftCheck, requireNeoTodoCheckUnmet } from './todo-completion.ts';
import { neoFollowUpMatter } from './todo-placement.ts';
import { neoTodoWorkRefusal } from './todo-work.ts';
import type {
  NeoTodoControls,
  NeoTodoDraftSchema,
  ResolvedNeoTodoDraft,
} from './todo-operations.ts';

export type NeoTodoDestination = { ask: NeoAsk } | { placement: NeoTodoPlacementWrite };
type AddInput = z.infer<typeof NeoTodoDraftSchema> & {
  askId?: string;
  input?: string;
  topic?: string;
  sourcePlan?: string | null;
  goal?: string | false;
  desktopApps?: string[];
  rankingId?: string;
  routingWarning?: string;
  routingRefusal?: NeoRoutingRefusal;
};
type Result = { ok: false; reason: string } | { ok: true; todo?: NeoTodo; records?: string[] };

export const DESKTOP_CONTROL_REFUSAL = {
  ok: false as const,
  reason:
    'desktop_control_requires_permission: Leave desktopControl out. A todo uses only the apps in its own desktopApps; call desktop.access.request {app} first so the Mac asks the human for that app.',
};

export function planDesktopTodoTarget<T extends NonNullable<AddInput['target']>>(
  target: T,
  models: readonly FallbackModelEntry[]
): { value: T } | { reason: Extract<Result, { ok: false }> } {
  if (target.verb !== 'start' || !isLocalDesktopStart(target))
    return {
      reason: {
        ok: false,
        reason: 'desktop_worker_required: Use a local HyperNeo start target for desktopApps.',
      },
    };
  if (target.model !== undefined) {
    const picked = pickDesktopEntry(models, { model: target.model, provider: target.provider });
    if ('reason' in picked) return { reason: { ok: false, reason: picked.reason } };
  }
  return { value: withoutDesktopWorkerEffort<T>(target) };
}

function planTodoWorker(
  input: AddInput,
  models: readonly FallbackModelEntry[]
): { value: AddInput } | { reason: Extract<Result, { ok: false }> } {
  if (input.named?.desktopControl === true) return { reason: DESKTOP_CONTROL_REFUSAL };
  if (!input.desktopApps) return { value: input };
  const target = planDesktopTodoTarget(
    input.target ?? { verb: 'start', adapter: 'hyperneo' },
    models
  );
  return 'reason' in target ? target : { value: { ...input, target: target.value } };
}

async function neoTodoDesktopScope(
  bundleIds: readonly string[],
  ask: NeoAsk,
  direct: boolean,
  name?: DesktopAppName
): Promise<{ value: NeoDesktopApp[] } | { reason: string }> {
  const resolved = await resolveDesktopApps(bundleIds, name);
  if ('reason' in resolved) return resolved;
  if ('missing' in resolved)
    return {
      reason: `app_not_found: no installed app has bundle id ${resolved.missing}. Use the bundleId desktop.access.request returned.`,
    };
  if (direct) return { value: resolved.value.map((app) => ({ ...app, seen: 'all' as const })) };
  for (const app of resolved.value) {
    const approved = ask.desktopApps?.find(({ bundleId }) => bundleId === app.bundleId);
    if (!approved)
      return {
        reason: `desktop_app_not_approved: ${app.name} is not on this ask's approved card. Propose a new ask with desktopApps so the card asks.`,
      };
    if (approved.seen !== 'all')
      return {
        reason:
          'desktop_consent_outdated: Propose a new ask with desktopApps and wait for approval.',
      };
  }
  return { value: resolved.value };
}

export async function planNeoTodoDestination(
  store: Pick<NeoAskTodoRepository, 'read'>,
  request: NeoTodoPlacementWrite['request']
): Promise<{ value: NeoTodoPlacementWrite } | { reason: Extract<Result, { ok: false }> }> {
  const planned = await store.read('planTodoPlacement', request, Date.now());
  return planned.kind === 'refuse'
    ? { reason: { ok: false, reason: planned.reason } }
    : { value: { request, planned } };
}

export async function recordNeoTodoAdmission(
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  controls: Pick<
    NeoTodoControls,
    'advance' | 'userFolder' | 'refreshIdentity' | 'proceed' | 'enabledPacks'
  >,
  destination: NeoTodoDestination,
  draft: ResolvedNeoTodoDraft,
  packs: readonly NeoPack[],
  rankingId?: string,
  scheduledTodo?: ScheduledTodoClaim,
  routingRefusal?: NeoRoutingRefusal
): Promise<Result> {
  const routing = draft.desktopScope?.length
    ? null
    : neoTodoRouting(controls.enabledPacks?.() ?? [], {
        rankingId,
        draft,
        target: draft.target,
      });
  const pending = routingRefusal
    ? {
        pending: true,
        providerPinned: draft.target?.verb === 'start' && !!draft.target.provider,
      }
    : null;
  const selection = pending ?? routing;
  const routed = selection ? { ...draft, named: { ...draft.named, routing: selection } } : draft;
  const result = await admitNeoTodo(
    store,
    sessions,
    controls,
    destination,
    routed,
    packs,
    scheduledTodo,
    routingRefusal
  );
  if (!result.ok || !result.todo || draft.target?.verb !== 'bind') return result;
  await controls.refreshIdentity?.(result.todo.id);
  const sent = await controls.proceed(result.todo.id, draft.instruction);
  return sent.ok
    ? result
    : { ...result, records: [...(result.records ?? []), `bind_unsent: ${sent.reason}`] };
}

async function admitNeoTodo(
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  controls: Pick<NeoTodoControls, 'advance' | 'userFolder'>,
  destination: NeoTodoDestination,
  draft: ResolvedNeoTodoDraft,
  packs: readonly NeoPack[],
  scheduledTodo?: ScheduledTodoClaim,
  routingRefusal?: NeoRoutingRefusal
): Promise<Result> {
  const pack = packs.find((entry) => entry.id === draft.check.pack);
  const covered = pack?.todos?.writerAdd && (await store.writerAddPacks()).includes(pack.id);
  if (!covered && !scheduledTodo) {
    const { recordNeoTodo } = await import('./todo-operations.ts');
    return recordNeoTodo(store, sessions, controls, destination, draft, packs);
  }
  const input = {
    ...('ask' in destination ? { askId: destination.ask.id } : destination),
    todoId: crypto.randomUUID(),
    scheduledTodo,
    routingRefusal,
    draft,
    now: Date.now(),
    userFolder: controls.userFolder ?? neoUserFolder(),
  };
  const receipt = await store.commitAdd(input);
  if (!receipt.ok) return receipt;
  const { start, ...result } = receipt;
  if (start) await controls.advance();
  return {
    ...result,
    ...(result.todo ? { todo: (await store.read('getTodo', result.todo.id)) ?? result.todo } : {}),
  };
}

export function wireNeoTodoAdd(
  definitions: readonly OperationDefinition[],
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  controls: NeoTodoControls,
  packs: () => readonly NeoPack[],
  project: <T extends NeoTodo>(todos: readonly T[]) => Promise<T[]>,
  inputs: NeoInputReads
): OperationDefinition[] {
  const add = (superpipe({})('neo.todo.add-through-writer') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (input: AddInput, caller: OperationCaller) => {
        const reason =
          caller.source === 'internal' &&
          input.estimate === undefined &&
          input.named?.workKind === undefined
            ? null
            : neoTodoWorkRefusal(input, controls.enabledPacks?.() ?? packs());
        return reason ? { reason: { ok: false as const, reason } } : { value: input };
      },
      ['input', 'caller'],
      'result:outcome'
    )
    .pipe(
      async (
        input: AddInput,
        caller: OperationCaller
      ): Promise<
        { value: NeoTodoPlacementWrite | null } | { reason: Extract<Result, { ok: false }> }
      > => {
        if (input.input || caller.source === 'internal') return { value: null };
        if (caller.role !== 'neo' || !caller.sessionId)
          return { reason: { ok: false, reason: NEO_INPUT_REQUIRED } };
        const { askId, title, after, desktopApps, goal } = input;
        return planNeoTodoDestination(store, {
          sessionId: caller.sessionId,
          title,
          askId,
          after: after.map(String),
          desktopApps,
          goal,
        });
      },
      ['outcome', 'caller'],
      'result:outcome'
    )
    .pipe((placement: NeoTodoPlacementWrite | null) => placement, 'outcome', 'placement')
    .pipe(
      (placement: NeoTodoPlacementWrite | null) =>
        placement?.planned.kind === 'open'
          ? neoFollowUpMatter(placement.planned.matter, Date.now())
          : null,
      'placement',
      'opened'
    )
    .pipe(
      (
        input: AddInput,
        caller: OperationCaller,
        placement: NeoTodoPlacementWrite | null,
        opened: NeoAsk | null
      ) =>
        resolveNeoInputMatter(
          store,
          inputs,
          caller,
          {
            ...input,
            matterId:
              placement?.planned.kind === 'join'
                ? placement.planned.matterId
                : (opened?.id ?? input.askId),
            statesSourcePlan: true,
            goal: input.input ? input.goal : undefined,
          },
          input.title
        ),
      ['input', 'caller', 'placement', 'opened'],
      'binding'
    )
    .pipe(
      async (binding: NeoInputBinding, input: AddInput, opened: NeoAsk | null) =>
        'reason' in binding
          ? binding
          : requireNeoTodoAddAsk(
              opened ?? (await store.read('getMatter', binding.value.matterId)),
              !input.input
            ),
      ['binding', 'input', 'opened'],
      'result:outcome'
    )
    .pipe((ask: NeoAsk) => ask, 'outcome', 'ask')
    .pipe(
      async (ask: NeoAsk) => {
        const facts = await store.read('matterFacts', { matterId: ask.id });
        return { ask, facts };
      },
      'outcome',
      'facts'
    )
    .pipe(
      ({
        ask,
        facts,
      }: {
        ask: NeoAsk;
        facts: Awaited<ReturnType<NeoAskTodoRepository['matterFacts']>>;
      }) =>
        requireAcceptedAsk(
          ask,
          facts.questions.find((question) => question.id === proposalQuestionId(ask.id)) ?? null,
          facts.questions,
          facts.todos
        ),
      'facts',
      'result:outcome'
    )
    .pipe(
      (input: AddInput) => (input.desktopApps ? (controls.desktopModels?.() ?? []) : []),
      'input',
      'desktopModels'
    )
    .pipe(planTodoWorker, ['input', 'desktopModels'], 'result:outcome')
    .pipe(
      async (input: AddInput, ask: NeoAsk, caller: OperationCaller) => {
        const { target } = input;
        if (input.desktopApps || target?.verb !== 'start') return { value: input };
        const enabled = controls.enabledPacks?.() ?? [];
        const rankStart = enabled.find((pack) => pack.rankStart)?.rankStart;
        if (!rankStart) return { value: input };
        const fixed = (await controls.identity?.(target.adapter, target.place?.daemon))
          ?.fixedProvider;
        const named = !!(target.model && target.effort && (target.provider ?? fixed));
        const selected = await rankStart({
          draft: input,
          target: { ...target, provider: target.provider ?? fixed },
          providerNamed: !!target.provider,
          scope: {
            repo: neoTodoRepository(input, enabled, { ask }) ?? undefined,
            projectId: ask.projectId ?? undefined,
          },
        }).catch((error: unknown) => {
          if (!named) throw error;
          return { reason: String(error) };
        });
        if (named)
          return {
            value:
              'warning' in selected && selected.warning
                ? { ...input, routingWarning: selected.warning }
                : input,
          };
        if ('reason' in selected)
          return caller.source === 'internal' && caller.scheduledTodo
            ? {
                value: {
                  ...input,
                  target: { ...target, provider: target.provider ?? fixed },
                  routingRefusal: selected,
                },
              }
            : { reason: { ok: false, reason: selected.reason } };
        const { rankingId, warning, ...identity } = selected;
        return {
          value: {
            ...input,
            rankingId,
            routingWarning: warning,
            target: { ...target, ...identity },
          },
        };
      },
      ['outcome', 'ask', 'caller'],
      'result:outcome'
    )
    .pipe((input: AddInput) => input, 'outcome', 'selected')
    .pipe(
      async (input: AddInput) => {
        const { resolveNeoTodoDraft } = await import('./todo-operations.ts');
        return resolveNeoTodoDraft(
          input,
          controls.resolveTarget,
          input.desktopApps || input.routingRefusal ? undefined : controls.identity
        );
      },
      'outcome',
      'result:outcome'
    )
    .pipe(
      async (draft: ResolvedNeoTodoDraft, ask: NeoAsk, input: AddInput) => {
        if (!input.desktopApps) return { value: draft };
        const scope = await neoTodoDesktopScope(
          input.desktopApps,
          ask,
          Boolean(input.input),
          controls.desktopAppName
        );
        return 'reason' in scope
          ? { reason: { ok: false as const, reason: scope.reason } }
          : { value: { ...draft, desktopScope: scope.value } };
      },
      ['outcome', 'ask', 'input'],
      'result:outcome'
    )
    .pipe(
      (draft: ResolvedNeoTodoDraft, ask: NeoAsk) =>
        readNeoTodoDraftCheck(packs(), { ...draft, askId: ask.id }),
      ['outcome', 'ask'],
      'held'
    )
    .pipe(
      (draft: ResolvedNeoTodoDraft, held: NeoTodoCheckResult | null) =>
        requireNeoTodoCheckUnmet(draft, held),
      ['outcome', 'held'],
      'result:outcome'
    )
    .pipe(
      (
        draft: ResolvedNeoTodoDraft,
        ask: NeoAsk,
        placement: NeoTodoPlacementWrite | null,
        input: AddInput,
        caller: OperationCaller
      ) =>
        recordNeoTodoAdmission(
          store,
          sessions,
          controls,
          placement ? { placement } : { ask },
          draft,
          packs(),
          input.rankingId,
          caller.source === 'internal' ? caller.scheduledTodo : undefined,
          input.routingRefusal
        ),
      ['outcome', 'ask', 'placement', 'selected', 'caller'],
      'outcome'
    )
    .pipe(
      async (result: Result, binding: NeoInputBinding, ask: NeoAsk) => {
        if (result.ok && 'value' in binding && binding.value.doneWhen)
          await store.editMatter(ask, 'done_when', binding.value.doneWhen, Date.now());
        return result;
      },
      ['outcome', 'binding', 'ask'],
      'outcome'
    )
    .pipe(
      async (result: Result, input: AddInput) => {
        if (!result.ok || !result.todo) return result;
        const [todo] = await project([result.todo]);
        return {
          ...result,
          todo,
          ...(input.routingWarning ? { warning: input.routingWarning } : {}),
        };
      },
      ['outcome', 'selected'],
      'outcome'
    )
    .endAsync('outcome') as (input: AddInput, caller: OperationCaller) => Promise<unknown>;
  return definitions.map((entry) =>
    entry.name === 'neo.todo.add'
      ? { ...entry, execute: (input, caller) => add(input as AddInput, caller) }
      : entry
  );
}
