import { neoFinishedFollowUpRemovalRefusal } from './todo-follow-up.ts';
import { isDeepStrictEqual } from 'node:util';
import { neoSourcePlanRefusal } from './source-plan.ts';
import { neoToolDescription } from '@hyperneo/prompts';
import { hasPendingTodoDecision, requireNeoTodoAddAsk } from './proposal.ts';
import type { FallbackModelEntry } from '@hyperneo/shared';
import type { ArtifactRef } from '@hyperneo/shared/types/artifact-file';
import type {
  NeoAsk,
  NeoDesktopApp,
  NeoQuestion,
  NeoTodo,
  NeoTodoCheck,
  NeoTodoHolder,
  NeoTodoWait,
} from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { MediaFields } from './card-media.ts';
import { NeoGoal } from './matter-goal.ts';
import { NeoTopicPick } from './matter-topic.ts';
import type {
  NeoAskTodoRepository,
  NeoTodoPatch,
} from '../../storage/repositories/neo-ask-todo-repository.ts';
import type { NeoTodoSessionRepository } from '../../storage/repositories/neo-todo-session-repository.ts';
import { ArtifactRefSchema, unregisteredArtifact } from '../artifacts/file-contracts.ts';
import type { ArtifactRefReader } from '../artifacts/read-operations.ts';
import {
  type AdapterIdentity,
  type Place,
  type WorkRef,
  type WorkStatus,
} from '../drivers/types.ts';
import type { OperationOutcome } from '../operations/invoke.ts';
import { isWaitingOnPrompt, readDriverLive } from './driver-work.ts';
import { WorkerIdentitySchema } from '../drivers/worker-identity-schema.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { isLocalUser } from '../operations/caller.ts';
import { getDataDir } from '../data-dir.ts';
import { type DesktopAppName, DesktopAppsSchema } from '../desktop/app-scope.ts';
import { neoEvidencePathRefusal } from './core-todo-checks.ts';
import {
  canonicalNeoTarget,
  NeoTodoAddTargetSchema,
  NeoTodoTargetSchema,
  neoTargetIdentityRefusal,
} from './driver-work.ts';
import {
  type NeoInputBinding,
  type NeoInputReads,
  noNeoInputReads,
  resolveNeoInputMatter,
} from './input-matter.ts';
import {
  neoAcceptsTodoWait,
  neoTodoRepository,
  type NeoPack,
  type NeoTodoCheckPeer,
  type NeoTodoPolicyScope,
  type NeoTodoRepositoryDraft,
} from './pack-contract.ts';
import { type NeoTodoDestination, wireNeoTodoAdd } from './todo-add-operation.ts';
import {
  readNeoTodoCompletion,
  requireNeoTodoMayFinish,
  sameNeoTodoCheck,
} from './todo-completion.ts';
import {
  NEO_TODO_PREREQUISITE_UNFINISHED,
  neoTodoAfterRefusal,
  neoTodoDependencyRefusal,
  neoTodoFinished,
  planNeoTodoDependencies,
} from './todo-dependencies.ts';
import { isNeoTodoStartable, neoTodoFailed } from './todo-runner.ts';
import { NEO_TODO_HOLD_RELEASED, neoTodoCovered } from './todo-state.ts';
import { TodoEstimate } from './todo-work.ts';

type Rejection = { ok: false; reason: string };
type Gate<T> = { value: T } | { reason: Rejection };
type TodoReceipt = { ok: true; todo?: NeoTodo; records?: string[] };
type TodoPlan = { todo: NeoTodo; patch: NeoTodoPatch; records?: string[] };

const fail = (reason: string): { reason: Rejection } => ({ reason: { ok: false, reason } });

const Text = z.string().trim().min(1);

export const TodoCheck = z.object({
  pack: Text,
  kind: Text,
  params: z.record(z.string(), z.unknown()).default({}),
});

type Ran = Promise<{ ok: true; todo: NeoTodo; records?: string[] } | Rejection>;

export interface NeoTodoControls {
  enabledPacks?(): readonly NeoPack[];
  userFolder?: string;
  desktopModels?(): readonly FallbackModelEntry[];
  resolveTarget(
    ref: WorkRef
  ): Promise<
    Gate<WorkRef> & { place?: Pick<Place, 'folder' | 'remotes'>; workerRemotes?: readonly string[] }
  >;
  refreshIdentity?(todoId: string): Promise<void>;
  identity?(adapter: string, daemon?: string): Promise<AdapterIdentity | undefined>;
  desktopAppName?: DesktopAppName;
  advance(): Promise<unknown>;
  recompute(todo: NeoTodo, patch: NeoTodoPatch): Promise<NeoTodo>;
  proceed(todoId: string, message: string): Ran;
  retry(todoId: string, message?: string): Ran;
  stop(todo: NeoTodo): Promise<string | null>;
  readWorkerStatus(todoId: string): Promise<OperationOutcome | null>;
}

export type NeoTodoWorkerRead = (
  ref: WorkRef,
  resolveTarget: NeoTodoControls['resolveTarget']
) => ReturnType<NeoTodoControls['resolveTarget']>;

const TodoPriority = z.enum(['low', 'normal', 'high', 'urgent']);

const WORK_MISSING =
  'work_missing: every todo needs an instruction: what its worker, or Neo for a step with no target, must do.';

const TodoDraft = z.object({
  title: Text,
  check: TodoCheck,
  instruction: z.string({ error: WORK_MISSING }).trim().min(1, { error: WORK_MISSING }),
  target: NeoTodoAddTargetSchema.optional(),
  named: z
    .record(z.string(), z.unknown())
    .refine((named) => named.desktopControl === undefined || named.desktopControl === true, {
      message: 'Use desktopControl: true only for a todo that needs the computer.',
    })
    .refine((named) => !('requestFrom' in named), {
      message:
        'Only the daemon records worker requests, when a session messages Neo. Leave requestFrom out of named.',
    })
    .refine((named) => !('workEstimate' in named), { message: 'Pass estimate as a todo field.' })
    .refine((named) => !('routing' in named), {
      message: 'The daemon records routing; pass rankingId instead.',
    })
    .nullable()
    .default(null),
  estimate: TodoEstimate.optional(),
  priority: TodoPriority.default('normal'),
  producesFollowUp: z
    .boolean()
    .optional()
    .describe(
      "True when research, inventory or other work yields follow-up todos. Once it finishes, its ask cannot settle done until a later todo exists (unstarted is fine). Add each follow-up with after: [this todo's id]."
    ),
  plan: z
    .boolean()
    .describe(
      'Required. True when this todo writes a design or a work plan; its steps list it in after, and it completes after a plan check and the human sign-off. An ask that carries out a plan written elsewhere starts with a plan todo whose evidence is that plan.'
    ),
  after: z
    .array(z.union([Text, z.number().int().min(0)]))
    .max(20)
    .describe(
      'Required. The earlier steps of this ask this todo waits for: indexes of earlier todos in the same neo.matter.propose call, or todo ids. [] means it waits for nothing. The daemon starts each step once everything it waits for is done.'
    ),
});

export const NeoTodoDraftSchema = TodoDraft;

const Add = TodoDraft.extend({
  askId: Text.optional().describe(
    'For a human request, pass input. When a plain human message (not a reply) continues an open ask you own, also pass that askId: the daemon records the message on that ask, and later calls with that input alone reach it. Without askId it opens a new ask. Without input, pass askId only for a new ask’s first steps; your own follow-up leaves it out and names in after the step it continues. A session-request ask is for the reply only; open a separate proposal to do work.'
  ),
  input: Text.optional().describe(
    'The id on the `<human-message>` tag of the human message this todo serves. The daemon picks its ask: the question or Neo message it replied to, else the ask opened for it, else its recorded follow-up binding, else a new one.'
  ),
  topic: NeoTopicPick.optional().describe(
    'The topic of a new ask, up to 12 display cells. Joining an existing ask keeps its topic.'
  ),
  sourcePlan: Text.max(300)
    .nullable()
    .optional()
    .describe(
      'Required when input opens a new ask: a link or artifact for a plan written elsewhere that this ask carries out, or null when there is none. Leave it out when the ask exists.'
    ),
  goal: NeoGoal,
  rankingId: Text.optional().describe(
    'The rankingId neo.model.rank returned for this step, so the daemon records which ranking the start followed.'
  ),
  desktopApps: DesktopAppsSchema.optional().describe(
    'Bundle ids of the apps on this Mac this todo drives. Each must be on its ask’s approved proposal card with the visibility disclosure, or the human message in input must directly ask for it. Uses a new local HyperNeo worker with the Desktop Control Models setting. Leave provider, model and effort out of the target.'
  ),
  after: z
    .array(Text)
    .max(20)
    .describe(
      'Required. Ids of the todos this one waits for or, without input, continues. [] means it waits for nothing. The daemon starts it once everything it waits for is done.'
    ),
});

export type NeoTodoPolicy = Pick<NeoPack, 'matterKey' | 'workKinds'> & {
  id: string;
  todos?: Pick<
    NonNullable<NeoPack['todos']>,
    | 'doneWhen'
    | 'supportsStandaloneCheck'
    | 'addUrls'
    | 'refuse'
    | 'record'
    | 'repository'
    | 'planRevision'
    | 'planConsentNeeded'
  >;
};

export function planNeoTodoDraft<T extends Pick<NeoTodo, 'check' | 'instruction'>>(
  draft: T,
  packs: readonly NeoTodoPolicy[],
  peers?: readonly NeoTodoCheckPeer[],
  boundWorker?: boolean
): Gate<T & { doneWhen: string; records?: string[] }> {
  const pack = draft.check && packs.find((item) => item.id === draft.check?.pack)?.todos;
  if (!draft.check || !pack)
    return fail('check_required: use a completion check from an installed pack.');
  const refused = pack.refuse?.({ ...draft, boundWorker }, peers);
  if (refused) return fail(`check_refused: ${refused}`);
  const recorded = pack.record?.(draft, peers);
  const doneWhen = pack.doneWhen?.(draft.check);
  if (!doneWhen) return fail(`check_unsupported: ${draft.check.pack}.${draft.check.kind}.`);
  return {
    value: {
      ...draft,
      doneWhen,
      ...(recorded ? { records: [recorded] } : {}),
    },
  };
}

export type ResolvedNeoTodoDraft = z.infer<typeof NeoTodoDraftSchema> & {
  workerRemotes?: readonly string[];
  desktopScope?: NeoDesktopApp[];
};

export function neoTodoReaddRecords(
  draft: Pick<NeoTodo, 'title' | 'check'>,
  peers: readonly NeoTodo[]
): string[] {
  const title = draft.title.trim().toLowerCase();
  const removed = peers.filter(
    (todo) =>
      todo.state === 'removed' &&
      todo.title.trim().toLowerCase() === title &&
      isDeepStrictEqual(todo.check, draft.check)
  );
  return removed.length
    ? [
        `todo_readded: same title and check as ${removed.length} removed todo(s): ${removed.map(({ id }) => id).join(', ')}.`,
      ]
    : [];
}

export async function resolveNeoTodoDraft(
  input: z.infer<typeof NeoTodoDraftSchema>,
  resolveTarget: NeoTodoControls['resolveTarget'],
  identity?: NeoTodoControls['identity']
): Promise<Gate<ResolvedNeoTodoDraft>> {
  const resolved =
    input.target && input.target.verb !== 'start' ? await resolveTarget(input.target.ref) : null;
  if (resolved && 'reason' in resolved) return resolved;
  const draft: ResolvedNeoTodoDraft =
    resolved && input.target && input.target.verb !== 'start'
      ? {
          ...input,
          target: { ...input.target, ref: resolved.value },
          workerRemotes: resolved.workerRemotes,
        }
      : input;
  const target = canonicalNeoTarget(draft.target);
  if ('reason' in target) return fail(target.reason);
  const refused = identity && (await neoTargetIdentityRefusal(target.value, identity));
  return refused ? fail(refused) : { value: { ...draft, target: target.value } };
}

export function neoTodoPlaceRefusal(
  draft: NeoTodoRepositoryDraft & Pick<NeoTodo, 'instruction'>,
  packs: readonly NeoTodoPolicy[],
  scope: NeoTodoPolicyScope
): string | null {
  return (
    packs
      .filter((pack) => pack.todos?.repository)
      .map((pack) => pack.todos?.refuse?.(draft, [], scope))
      .find(Boolean) ?? null
  );
}

export const neoTodoBindRefusal = (
  target: ResolvedNeoTodoDraft['target'],
  family: readonly NeoTodo[],
  dependsOn: readonly string[]
) =>
  target?.verb === 'bind' &&
  !dependsOn.every((id) => neoTodoFinished(family.find((todo) => todo.id === id)))
    ? NEO_TODO_PREREQUISITE_UNFINISHED
    : null;

export function recordNeoTodoTarget(
  todos: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  todo: NeoTodo,
  target: NonNullable<ResolvedNeoTodoDraft['target']>,
  now: number
): NeoTodo {
  if (target.verb !== 'bind') {
    sessions.create(todo.id, target);
    return todo;
  }
  sessions.bind(todo.id, target.ref, now);
  return todos.updateTodo(todo, { state: 'doing', startedAt: now }, now);
}

export async function addNeoTodo(
  todos: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  controls: Pick<NeoTodoControls, 'advance' | 'resolveTarget' | 'identity' | 'userFolder'>,
  ask: NeoAsk,
  input: ResolvedNeoTodoDraft,
  packs: readonly NeoPack[]
): Promise<{ ok: true; todo?: NeoTodo; records?: string[] } | Rejection> {
  const resolved = await resolveNeoTodoDraft(input, controls.resolveTarget, controls.identity);
  if ('reason' in resolved) return resolved.reason;
  const current = todos.getMatter(ask.id);
  if (!current) return { ok: false, reason: 'not_found: no such ask.' };
  return recordNeoTodo(todos, sessions, controls, { ask: current }, resolved.value, packs);
}

export async function recordNeoTodo(
  todos: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  controls: Pick<NeoTodoControls, 'advance' | 'userFolder'>,
  destination: NeoTodoDestination,
  input: ResolvedNeoTodoDraft,
  packs: readonly NeoPack[]
): Promise<{ ok: true; todo?: NeoTodo; records?: string[] } | Rejection> {
  const result = todos.inTransaction(() =>
    writeNeoTodo(todos, sessions, destination, input, packs)
  );
  if (!result.ok) return result;
  if (input.target && input.target.verb !== 'bind') await controls.advance();
  return { ...result, todo: todos.getTodo(result.todo.id) ?? result.todo };
}

function writeNeoTodo(
  todos: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  destination: NeoTodoDestination,
  input: ResolvedNeoTodoDraft,
  packs: readonly NeoPack[]
): { ok: true; todo: NeoTodo; records?: string[] } | Rejection {
  const id = crypto.randomUUID();
  const now = Date.now();
  const placed =
    'ask' in destination
      ? { value: { ask: destination.ask, after: input.after, opens: false } }
      : todos.placeTodo(destination.placement, packs, now);
  if ('reason' in placed) return placed.reason;
  const { ask, after, opens } = placed.value;
  const goal = 'ask' in destination ? destination.goal : undefined;
  const taken = goal && todos.matterGoalRefusal(ask.id, goal);
  if (taken) return { ok: false, reason: taken };
  const planned = planNeoTodoDraft({ ...input, after }, packs);
  if ('reason' in planned) return planned.reason;
  const draft = planned.value;
  const peers = todos.listTodos(ask.id);
  const scope = { ask, workerRemotes: input.workerRemotes };
  const repo = neoTodoRepository(draft, packs, scope);
  const placeless = neoTodoPlaceRefusal(draft, packs, scope);
  if (placeless) return { ok: false, reason: placeless };
  const misplaced = neoEvidencePathRefusal(input.check, null, getDataDir());
  if (misplaced) return { ok: false, reason: misplaced };
  const open = requireNeoTodoAddAsk(ask);
  if ('reason' in open) return open.reason;
  const accepted = planNeoTodoDraft(draft, packs, peers);
  if ('reason' in accepted) return accepted.reason;
  const records = [...(accepted.value.records ?? []), ...neoTodoReaddRecords(draft, peers)];
  const refused = neoTodoAfterRefusal(todos.listFamilyTodos(ask.id), null, draft.after);
  if (refused) return { ok: false, reason: refused };
  const dependsOn = planNeoTodoDependencies(
    todos.listFamilyTodos(ask.id),
    id,
    draft.after.map(String)
  );
  if (typeof dependsOn === 'string')
    return { ok: false, reason: neoTodoDependencyRefusal(dependsOn) };
  const unplanned = neoSourcePlanRefusal(ask, [
    ...todos.listTodos(ask.id),
    { id, state: 'todo', dependsOn, plan: draft.plan },
  ]);
  if (unplanned) return { ok: false, reason: unplanned };
  const family = todos.listFamilyTodos(ask.id);
  const frozen = todos.planFreeze(family, [...family, { ...draft, id, state: 'todo', dependsOn }]);
  if (frozen) return { ok: false, reason: frozen };
  const unfinished = neoTodoBindRefusal(draft.target, family, dependsOn);
  if (unfinished) return { ok: false, reason: unfinished };
  if (opens) todos.openMatter(ask);
  if (goal) todos.commitMatterEdit(ask.id, ask.sessionId, 'done_when', goal, now);
  const inserted = todos.addTodo(id, ask.id, { ...draft, dependsOn, approvedAt: now }, now, repo);
  const added = draft.target
    ? recordNeoTodoTarget(todos, sessions, inserted, draft.target, now)
    : inserted;
  return { ok: true, todo: added, ...(records.length ? { records } : {}) };
}

const Edit = z.object({
  todoId: Text,
  title: Text.optional(),
  addUrls: z.array(Text).min(1).optional(),
  check: TodoCheck.optional(),
  doneWhen: Text.optional(),
  done: z.enum(['met', 'reported']).optional(),
  evidence: Text.optional(),
  artifacts: z.array(ArtifactRefSchema).min(1).max(16).optional(),
  priority: TodoPriority.optional(),
  instruction: Text.optional(),
  deliveryScope: z
    .enum(['design', 'implementation'])
    .optional()
    .describe(
      'implementation includes the build steps in plan sign-off. The design scope can only be selected by the human on a designScope card. Both scopes require a build before the matter settles done.'
    ),
  target: NeoTodoTargetSchema.optional(),
  rankingId: Text.optional().describe(
    'The rankingId neo.model.rank returned for this step, so the daemon records which ranking the start followed.'
  ),
  hold: z
    .never({
      error: 'hold is its own operation: use neo.todo.hold {todoId, reason}; reason null releases.',
    })
    .optional(),
  wait: z
    .never({
      error: 'wait is its own operation: use neo.todo.wait {todoId, reason, until?, reviewAt?}.',
    })
    .optional(),
  after: z
    .array(Text)
    .max(20)
    .optional()
    .describe('Replace the todo ids this todo waits for; [] lets it run alongside the others.'),
  estimate: z.never({ error: 'estimate is fixed when the todo is added.' }).optional(),
});
type EditPlan = Omit<z.infer<typeof Edit>, 'hold' | 'wait'> & {
  hold?: string | null;
  wait?: string | null;
  until?: NeoTodoCheck;
  reviewAt?: number;
  probe?: NeoTodoWait['probe'];
  driverLimit?: 'continue' | 'start';
  resumeWorker?: true;
  waitResult?: { since: number; failure?: { url: string; reason: string } };
};

const Hold = z.object({
  todoId: Text,
  reason: Text.nullable().describe('Why the human sets this step aside; null releases it.'),
  humanMessage: z
    .uuid()
    .optional()
    .describe('Id of the human message that asked to pause or resume this step.'),
});

const Wait = z.object({
  todoId: Text,
  reason: Text.nullable().describe('What this step waits for; null stops waiting.'),
  until: z.unknown().optional().describe('Pack condition; the todo resumes when it is met.'),
  probe: z.object({ every: z.number().int().min(1).max(240), ask: Text }).optional(),
  reviewAt: z
    .number()
    .optional()
    .describe(
      'Epoch milliseconds. Alone, the todo resumes then. With until or a probe, Neo reviews the wait then if it is still open.'
    ),
});

type WaitRequest = z.infer<typeof Wait>;
type NeoWaitPrompt = 'question' | 'bare' | 'unread' | null;
type WaitFacts = Omit<WaitRequest, 'until'> & {
  until?: NeoTodoCheck | null;
  prompt: NeoWaitPrompt;
};

export function readNeoWaitPrompt(
  status: OperationOutcome | null,
  stored: WorkStatus | null
): NeoWaitPrompt {
  if (!status) return null;
  const live = readDriverLive(status);
  if (!live) return stored === 'needs_you' ? 'unread' : null;
  if (!isWaitingOnPrompt(live)) return null;
  return live.turnQuestion ? 'question' : 'bare';
}

const WAIT_AT_PROMPT = {
  question:
    'worker_at_prompt: no wait is needed. The daemon stores the question on its next pass and wakes you. Then call neo.question.ask {kind: "relay", todoId, text, options}, with options: [] if it lists none; the card is the wait.',
  bare: 'worker_at_prompt: it cannot be relayed. Call neo.question.ask {kind: "choice", askId, todoId, text, options: ["I answered in the app"]}, plus retireWhen if the step has no check. The step stays blocked by its worker.',
  unread: 'worker_status_unavailable: retry when the worker status can be confirmed.',
};

export function readNeoTodoWait(
  input: WaitRequest,
  packs: readonly NeoPack[],
  prompt: NeoWaitPrompt
): WaitFacts {
  if (input.until === undefined) return { ...input, until: undefined, prompt };
  if (input.reason === null) return { ...input, until: null, prompt };
  const condition = TodoCheck.strict().safeParse(input.until);
  return {
    ...input,
    prompt,
    until:
      condition.success && neoAcceptsTodoWait(packs, condition.data, input.todoId)
        ? condition.data
        : null,
  };
}

export function admitNeoTodoWait(
  input: WaitFacts,
  now: number
): Gate<Parameters<WriteNeoTodoPause>[0]> {
  const hasEnd = input.until !== undefined || input.reviewAt !== undefined || !!input.probe;
  if (input.reason === null)
    return hasEnd
      ? fail('invalid_wait: stopping a wait takes only todoId and reason null.')
      : { value: { todoId: input.todoId, wait: null } };
  if (input.prompt) return fail(WAIT_AT_PROMPT[input.prompt]);
  if (!hasEnd)
    return fail(
      'wait_needs_end: pass until for a condition (another todo: {pack: "core", kind: "todo_done", params: {todoId}}), reviewAt for a time, or probe for a worker check.'
    );
  if (input.until === null)
    return fail('unsupported_until: use a supported wait condition with valid parameters.');
  if (
    input.reviewAt !== undefined &&
    (input.reviewAt <= now || input.reviewAt > now + 30 * 24 * 3_600_000)
  )
    return fail('invalid_review_at: reviewAt must be within the next 30 days.');
  return {
    value: {
      todoId: input.todoId,
      wait: input.reason,
      ...(input.until ? { until: input.until } : {}),
      ...(input.reviewAt !== undefined ? { reviewAt: input.reviewAt } : {}),
      ...(input.probe ? { probe: input.probe } : {}),
    },
  };
}

const NEO_TODO_RESUMED = 'The human resumed this step. Carry on where you stopped.';

export const neoTodoResumesWorker = (
  request: { hold?: string | null },
  receipt: TodoReceipt | Rejection,
  answered: (todo: NeoTodo) => boolean
) =>
  request.hold === null &&
  receipt.ok &&
  receipt.todo?.blockedReason === NEO_TODO_HOLD_RELEASED &&
  !answered(receipt.todo);

export function admitNeoTodoHold(
  input: Pick<z.infer<typeof Hold>, 'humanMessage'>,
  holder: NeoTodoHolder,
  cited: boolean
): string | null {
  if (holder === 'human') return null;
  if (input.humanMessage === undefined)
    return 'hold_is_human: only the human pauses or resumes a step. Pass humanMessage, the id of their message that asked for it. To wait for a condition or a time, use neo.todo.wait.';
  return cited
    ? null
    : 'hold_not_human_message: humanMessage must be a message the human sent you.';
}

function neoTodoHolder(caller: OperationCaller): NeoTodoHolder {
  return isLocalUser(caller) && (!caller.device || caller.device.kind === 'human')
    ? 'human'
    : 'agent';
}

export type WriteNeoTodoPause = (
  input: {
    todoId: string;
    hold?: string | null;
    wait?: string | null;
    until?: NeoTodoCheck;
    reviewAt?: number;
    probe?: NeoTodoWait['probe'];
  },
  caller: OperationCaller
) => Promise<TodoReceipt | Rejection>;

const Remove = z.object({
  todoId: Text,
  reason: Text,
  replacedBy: Text.optional(),
  dependents: z
    .enum(['continue', 'remove'])
    .optional()
    .describe(
      'What the unstarted todos that wait for this one do: continue without it, or be removed too. Leave it out when the human has not said; they then wait, and deciding is your next step.'
    ),
});

export const NeoTodoSchema = z.object({
  ...MediaFields,
  worker: WorkerIdentitySchema.nullable().optional(),
  desktopApps: z.array(z.object({ bundleId: z.string(), name: z.string() })).optional(),
  id: z.string(),
  askId: z.string(),
  position: z.number(),
  title: z.string(),
  doneWhen: z.string(),
  check: TodoCheck.nullable(),
  instruction: z.string().nullable(),
  named: z.record(z.string(), z.unknown()).nullable(),
  estimate: TodoEstimate.optional(),
  state: z.enum(['todo', 'doing', 'blocked', 'done', 'removed']),
  reason: z.string().nullable(),
  blockedReason: z.string().nullable(),
  nextAction: z.string().nullable(),
  blockedBy: z
    .enum(['check', 'worker', 'failure', 'environment', 'stalled', 'worktree', 'held', 'waiting'])
    .nullable(),
  priority: TodoPriority,
  dependsOn: z.array(z.string()).nullable(),
  replacedBy: z.string().nullable(),
  addedAfterStart: z.boolean(),
  approvedAt: z.number().nullable(),
  approvalQuestionId: z.string().nullable(),
  producesFollowUp: z.literal(true).optional(),
  plan: z.literal(true).optional(),
  deliveryScope: z.enum(['design', 'implementation']).optional(),
  report: z.string().nullable(),
  evidence: z.string().nullable(),
  artifacts: z.array(ArtifactRefSchema).readonly().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
});

export const TodoResult = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({
    ok: z.literal(true),
    todo: NeoTodoSchema.optional(),
    records: z.array(z.string()).optional(),
    warning: z.string().optional(),
  }),
]);

export function requireNeoOpenAsk(ask: NeoAsk | null): Gate<NeoAsk> {
  if (!ask) return fail('not_found: no such ask.');
  if (ask.status !== 'open') return fail(`ask_settled: this ask is ${ask.status}.`);
  return { value: ask };
}

export function requireNeoOpenTodo(todo: NeoTodo | null, ask: NeoAsk | null): Gate<NeoTodo> {
  if (!todo) return fail('not_found: no such todo.');
  const open = requireNeoOpenAsk(ask);
  return 'reason' in open ? open : { value: todo };
}

export function requireNeoHoldCardClear(
  todo: NeoTodo,
  input: { hold?: string | null; wait?: string | null },
  cards: readonly NeoQuestion[]
): Gate<NeoTodo> {
  return (input.hold ?? input.wait) != null && neoTodoCovered(todo, cards)
    ? fail('already_waiting: this todo already waits on an open card; answer that one.')
    : { value: todo };
}

export function planNeoTodoEdit(todo: NeoTodo, input: EditPlan, now = Date.now()): Gate<TodoPlan> {
  if (todo.plan && input.done && (input.check || input.addUrls))
    return fail('plan_check_edit_with_done: edit the plan check before marking the plan done.');
  const restore = todo.state === 'removed' && !!input.target;
  if (todo.state === 'removed' && !restore) return fail('todo_removed: this todo was removed.');
  if (restore && input.done)
    return fail('restore_with_done: restore the todo first; it finishes after its new work.');
  if (input.done && !input.evidence)
    return fail('evidence_missing: ticking a todo needs evidence.');
  if (input.artifacts && !input.done)
    return fail('evidence_missing: artifacts are evidence; pass them with done.');
  if (input.after && todo.startedAt !== null)
    return fail(
      'already_started: what a started todo waits for cannot change; to pause it until another todo is done, use neo.todo.wait with until {pack: "core", kind: "todo_done", params: {todoId}}.'
    );
  const held = todo.state === 'blocked' && todo.blockedBy === 'held';
  const waiting = todo.state === 'blocked' && todo.blockedBy === 'waiting';
  const workerBlocked = todo.state === 'blocked' && todo.blockedBy === 'worker';
  const observed = input.waitResult;
  if (observed && (!waiting || todo.wait?.since !== observed.since))
    return fail('wait_changed: the todo no longer waits on that.');
  if (observed?.failure) {
    if (!todo.wait || todo.wait.failed) return fail('wait_failed: already recorded.');
    const { url, reason } = observed.failure;
    return { value: { todo, patch: { wait: { ...todo.wait, failed: { url, reason, at: now } } } } };
  }
  if (input.deliveryScope && !todo.plan)
    return fail('not_a_plan: only a plan todo has a delivery scope.');
  if (input.deliveryScope === 'design' && todo.deliveryScope !== 'design')
    return fail(
      'design_scope_human: only the human can limit sign-off to the design. The matter still needs a build.'
    );
  if (input.target && !input.instruction)
    return fail('work_incomplete: a target needs an instruction in the same edit.');
  if (
    input.instruction &&
    !restore &&
    (todo.startedAt !== null || !(isNeoTodoStartable(todo) || held || waiting))
  )
    return fail('has_work: only a todo that has not started can be given new work.');
  if ((input.hold !== undefined || input.wait !== undefined) && (input.done || input.artifacts))
    return fail('hold_with_done: hold, wait or release a todo separately from ticking it done.');
  if (
    (input.hold || input.wait) &&
    !isNeoTodoStartable(todo) &&
    todo.state !== 'doing' &&
    !workerBlocked &&
    !held &&
    !waiting
  )
    return fail(
      `not_holdable: only a todo not yet started, running or blocked on its worker can be held or wait; this one is ${todo.state}.`
    );
  if (input.wait && held) return fail('todo_held: the human set this todo aside.');
  if (input.hold === null && !held) return fail('not_held: this todo is not held.');
  if (input.wait === null && !waiting) return fail('not_waiting: this todo is not waiting.');
  const currentWait = todo.wait;
  if (
    input.wait &&
    waiting &&
    currentWait &&
    !currentWait.failed &&
    !currentWait.driverLimit &&
    isDeepStrictEqual(input.until, currentWait.until) &&
    isDeepStrictEqual(input.probe, currentWait.probe) &&
    (input.reviewAt === undefined ||
      input.reviewAt === currentWait.reviewAt ||
      (!!input.until && input.reviewAt > (currentWait.reviewAt ?? 0)))
  )
    return fail(
      `wait_repeated: todo ${todo.id} already waits on that condition. Its wait is unchanged.`
    );
  const since = Math.max(now, todo.updatedAt + 1);
  const reviewAt =
    input.reviewAt ??
    (input.probe
      ? since + Math.max(3_600_000, 4 * input.probe.every * 60_000)
      : input.until
        ? since + 7 * 24 * 3_600_000
        : undefined);
  const resume =
    todo.startedAt === null
      ? { state: 'todo' as const }
      : {
          state: 'blocked' as const,
          blockedBy: 'worker' as const,
          blockedReason: NEO_TODO_HOLD_RELEASED,
          nextAction: 'Continue the worker.',
        };
  return {
    value: {
      todo,
      patch: {
        ...(restore
          ? { state: 'todo', reason: null, replacedBy: null, startedAt: null, finishedAt: null }
          : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.doneWhen ? { doneWhen: input.doneWhen } : {}),
        ...(input.done ? { state: 'done', finishedAt: now } : {}),
        ...(input.done === 'met' ? { evidence: input.evidence } : {}),
        ...(input.done === 'reported' ? { report: input.evidence } : {}),
        ...(input.artifacts ? { artifacts: input.artifacts } : {}),
        ...(input.priority ? { priority: input.priority } : {}),
        ...(input.instruction ? { instruction: input.instruction } : {}),
        ...(input.deliveryScope ? { deliveryScope: input.deliveryScope } : {}),
        ...(input.hold
          ? {
              state: 'blocked',
              blockedBy: 'held',
              hold: { heldAt: since },
              blockedReason: input.hold,
              nextAction: 'Release it when ready.',
            }
          : {}),
        ...(input.wait
          ? {
              state: 'blocked',
              blockedBy: 'waiting',
              wait: {
                since,
                ...(input.until ? { until: input.until } : {}),
                ...(input.probe ? { probe: input.probe } : {}),
                ...(reviewAt !== undefined ? { reviewAt } : {}),
                ...(input.driverLimit ? { driverLimit: input.driverLimit } : {}),
                ...(input.resumeWorker ? { resumeWorker: true } : {}),
              },
              blockedReason: input.wait,
              nextAction: 'It resumes when the wait ends.',
            }
          : {}),
        ...(input.hold === null || input.wait === null ? resume : {}),
        ...(input.after ? { dependsOn: input.after } : {}),
      },
    },
  };
}

export function requireNeoTodoArtifacts(
  plan: TodoPlan,
  registered: readonly (ArtifactRef | null)[]
): Gate<TodoPlan> {
  const unknown = unregisteredArtifact(plan.patch.artifacts ?? [], registered);
  return unknown
    ? fail(
        `invalid_artifact_reference: artifact "${unknown.artifactId}" is not one you can attach as given; pass the original reference artifact.file.get returned; working files use their absolute path.`
      )
    : { value: plan };
}

export function requireNeoTodoCardsAnswered<T extends TodoPlan>(
  plan: T,
  questions: readonly NeoQuestion[]
): Gate<T> {
  const card =
    (plan.patch.state === 'done' || plan.patch.blockedBy === 'check') &&
    questions.find((question) => question.state === 'open' && question.todoId === plan.todo.id);
  return card
    ? fail(`card_unanswered: card ${card.id} is still waiting for the human.`)
    : { value: plan };
}

export function planNeoTodoRemove(
  todo: NeoTodo,
  todos: NeoTodo[],
  input: z.infer<typeof Remove>
): Gate<TodoPlan> {
  if (todo.state === 'removed') return fail('todo_removed: this todo was already removed.');
  const refusal = neoFinishedFollowUpRemovalRefusal(todo);
  if (refusal) return fail(refusal);
  const invalid =
    input.replacedBy &&
    (!todos.some(
      (other) => other.id === input.replacedBy && other.id !== todo.id && other.state !== 'removed'
    ) ||
      typeof planNeoTodoDependencies(todos, todo.id, [input.replacedBy]) === 'string');
  return {
    value: {
      todo,
      patch: {
        state: 'removed',
        reason: input.reason,
        replacedBy: invalid ? null : (input.replacedBy ?? null),
      },
      ...(invalid
        ? {
            records: [
              `replacement_missing: ${input.replacedBy} is not another todo on this ask; removal recorded without a replacement link.`,
            ],
          }
        : {}),
    },
  };
}

const Continue = z.object({ todoId: Text, message: Text.optional() });

export const NeoTodoDoneInput = z.object({ todoId: Text, reason: Text.optional() });

export function planNeoTodoDone(
  todo: NeoTodo,
  input: z.infer<typeof NeoTodoDoneInput>,
  now = Date.now()
): Gate<TodoPlan> {
  if (!['todo', 'doing', 'blocked'].includes(todo.state))
    return fail(`todo_not_live: this todo is ${todo.state}.`);
  return {
    value: {
      todo,
      patch: {
        state: 'done',
        finishedAt: now,
        ...(input.reason ? { evidence: input.reason } : {}),
      },
    },
  };
}

export function createNeoTodoOperations(
  todos: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  controls: NeoTodoControls,
  packs: () => readonly NeoPack[],
  artifact: ArtifactRefReader,
  project: <T extends NeoTodo>(todos: readonly T[]) => Promise<T[]> = async (todos) => [...todos],
  inputs: NeoInputReads = noNeoInputReads,
  writePause?: WriteNeoTodoPause
) {
  const present = async (result: TodoReceipt | Rejection) => {
    if (!result.ok || !result.todo) return result;
    const [todo] = await project([result.todo]);
    return { ...result, todo };
  };
  const completion = (plan: TodoPlan) =>
    plan.patch.state === 'done' ? readNeoTodoCompletion(packs(), plan.todo) : null;
  const cards = (plan: { todo: NeoTodo }) => todos.listQuestions(plan.todo.askId);
  const withCheck = (plan: TodoPlan, input: EditPlan): Gate<TodoPlan> => {
    if (!input.addUrls && !input.check) return { value: plan };
    const requested = { ...plan.todo, check: input.check ?? plan.todo.check };
    const pack = packs().find((pack) => pack.id === requested.check?.pack)?.todos;
    const appended = input.addUrls ? pack?.addUrls?.(requested, input.addUrls) : null;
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
      packs(),
      todos.listTodos(plan.todo.askId),
      !!sessions.readRef(plan.todo.id)
    );
    if ('reason' in accepted) return accepted;
    const records = [
      ...(accepted.value.records ?? []),
      ...(input.addUrls && !appended
        ? [
            `check_urls_unsupported: URLs recorded without changing the check: ${input.addUrls.join(', ')}`,
          ]
        : []),
      ...(input.doneWhen
        ? [
            `done_when_regenerated: doneWhen supplied with a check edit was replaced by the check's wording.`,
          ]
        : []),
    ];
    return {
      value: {
        todo: accepted.value,
        patch: { ...plan.patch, check, doneWhen: accepted.value.doneWhen },
        ...(records.length ? { records } : {}),
      },
    };
  };
  const write = async (plan: TodoPlan, input?: EditPlan): Promise<TodoReceipt | Rejection> => {
    const checked = plan.todo;
    const pausing = (input?.hold ?? input?.wait) != null;
    if (input?.addUrls || input?.check || input?.hold !== undefined || input?.wait !== undefined) {
      const latest = requireNeoOpenTodo(
        todos.getTodo(plan.todo.id),
        todos.getMatter(plan.todo.askId)
      );
      if ('reason' in latest) return latest.reason;
      const clear = requireNeoHoldCardClear(
        latest.value,
        input,
        pausing ? todos.todoCards(latest.value) : []
      );
      if ('reason' in clear) return clear.reason;
      if (pausing && checked.startedAt !== latest.value.startedAt)
        return { ok: false, reason: 'todo_changed: the worker changed; retry the hold.' };
      const edited = planNeoTodoEdit(latest.value, input);
      if ('reason' in edited) return edited.reason;
      const rebased = withCheck(edited.value, input);
      if ('reason' in rebased) return rebased.reason;
      plan = rebased.value;
    }
    if (plan.patch.state === 'done' || plan.patch.blockedBy === 'check') {
      const latest = requireNeoOpenTodo(
        todos.getTodo(plan.todo.id),
        todos.getMatter(plan.todo.askId)
      );
      if ('reason' in latest) return latest.reason;
      if (!sameNeoTodoCheck(checked, input?.addUrls || input?.check ? plan.todo : latest.value))
        return {
          ok: false,
          reason: 'todo_changed: completion check changed; retry with the current check.',
        };
      const answered = requireNeoTodoCardsAnswered(plan, cards(plan));
      if ('reason' in answered) return answered.reason;
    }
    if (plan.patch.check) {
      const accepted = planNeoTodoDraft(
        plan.todo,
        packs(),
        todos.listTodos(plan.todo.askId),
        !!sessions.readRef(plan.todo.id)
      );
      if ('reason' in accepted) return accepted.reason;
    }
    const todo = await controls.recompute(plan.todo, plan.patch);
    return {
      ok: true,
      todo,
      ...(plan.records ? { records: plan.records } : {}),
    };
  };
  const stopAndWrite = async (plan: TodoPlan): Promise<TodoReceipt | Rejection> => {
    const failed = await controls.stop(plan.todo);
    return failed
      ? { ok: false, reason: `${failed}; the todo is unchanged, its session may still run.` }
      : write(plan);
  };
  const admit = (ask: NeoAsk | null, todo: NeoTodo) =>
    ask && ask.status !== 'open'
      ? {
          reason: {
            ok: true as const,
            todo,
            records: [`ask_settled: this ask is ${ask.status}; no change was made.`],
          },
        }
      : requireNeoOpenTodo(todo, ask);
  const owned = (pipeline: PipelineAPI) =>
    pipeline
      .input(['input', 'caller'])
      .pipe((input: { todoId: string }) => todos.getTodo(input.todoId), 'input', 'todo')
      .pipe((todo: NeoTodo | null) => (todo ? todos.getMatter(todo.askId) : null), 'todo', 'ask')
      .pipe(
        (todo: NeoTodo | null, ask: NeoAsk | null) =>
          todo ? admit(ask, todo) : requireNeoOpenTodo(todo, ask),
        ['todo', 'ask'],
        'result:outcome'
      );

  const add = (superpipe({})('neo.todo.add') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (input: z.infer<typeof Add>, caller: OperationCaller) =>
        resolveNeoInputMatter(
          todos,
          inputs,
          caller,
          { ...input, matterId: input.askId, statesSourcePlan: true },
          input.title
        ),
      ['input', 'caller'],
      'binding'
    )
    .pipe(
      (binding: NeoInputBinding) =>
        'reason' in binding
          ? binding
          : requireNeoTodoAddAsk(todos.getMatter(binding.value.matterId)),
      'binding',
      'result:outcome'
    )
    .pipe(
      async (ask: NeoAsk, input: z.infer<typeof Add>): Promise<TodoReceipt | Rejection> =>
        addNeoTodo(todos, sessions, controls, ask, input, packs()),
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof Add>,
    caller: OperationCaller
  ) => Promise<TodoReceipt | Rejection>;

  const edit = owned(superpipe({})('neo.todo.edit') as PipelineAPI)
    .pipe(
      (todo: NeoTodo, input: EditPlan) =>
        requireNeoHoldCardClear(
          todo,
          input,
          (input.hold ?? input.wait) != null ? todos.todoCards(todo) : []
        ),
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(planNeoTodoEdit, ['outcome', 'input'], 'result:outcome')
    .pipe(
      (plan: { patch: NeoTodoPatch }, caller: OperationCaller) =>
        (plan.patch.artifacts ?? []).map((ref) => artifact(ref.artifactId, caller)),
      ['outcome', 'caller'],
      'registered'
    )
    .pipe(requireNeoTodoArtifacts, ['outcome', 'registered'], 'result:outcome')
    .pipe(withCheck, ['outcome', 'input'], 'result:outcome')
    .pipe(completion, 'outcome', 'completion')
    .pipe(requireNeoTodoMayFinish, ['outcome', 'completion'], 'result:outcome')
    .pipe(
      async (plan: TodoPlan, input: EditPlan): Promise<Gate<TodoPlan>> => {
        const failed =
          (input.hold || input.wait) && plan.todo.startedAt !== null
            ? await controls.stop(plan.todo)
            : null;
        return failed
          ? fail(`${failed}; the todo is unchanged, its session may still run.`)
          : { value: plan };
      },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(write, ['outcome', 'input'], 'outcome')
    .endAsync('outcome') as (
    input: EditPlan,
    caller: OperationCaller
  ) => Promise<TodoReceipt | Rejection>;

  const remove = owned(superpipe({})('neo.todo.remove') as PipelineAPI)
    .pipe(
      (todo: NeoTodo, input: z.infer<typeof Remove>) =>
        planNeoTodoRemove(todo, todos.listTodos(todo.askId), input),
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(stopAndWrite, 'outcome', 'outcome')
    .endAsync('outcome') as (
    input: z.infer<typeof Remove>,
    caller: OperationCaller
  ) => Promise<TodoReceipt | Rejection>;

  const proceed = owned(superpipe({})('neo.todo.continue') as PipelineAPI)
    .pipe(
      (todo: NeoTodo): Gate<NeoTodo> =>
        todo.blockedBy === 'held'
          ? fail('todo_held: the human paused this step; resume it with neo.todo.hold first.')
          : { value: todo },
      'outcome',
      'result:outcome'
    )
    .pipe(
      (todo: NeoTodo): Gate<NeoTodo> =>
        hasPendingTodoDecision(todos.listQuestions(todo.askId), todo.id)
          ? fail('human_decision_required: the human must answer this work decision.')
          : { value: todo },
      'outcome',
      'result:outcome'
    )
    .pipe(
      (todo: NeoTodo, input: z.infer<typeof Continue>): Gate<NeoTodo> =>
        input.message || neoTodoFailed(todo)
          ? { value: todo }
          : fail('message_required: say what its session should do next.'),
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      async (todo: NeoTodo): Promise<Gate<NeoTodo>> => {
        const ref = todo.startedAt === null ? null : sessions.readRef(todo.id);
        if (!ref) return { value: todo };
        const resolved = await controls.resolveTarget(ref);
        const reason = neoTodoPlaceRefusal(
          { ...todo, target: { verb: 'send', ref: 'value' in resolved ? resolved.value : ref } },
          packs(),
          {
            ask: todos.getMatter(todo.askId),
            todo,
            workerRemotes: 'value' in resolved ? resolved.workerRemotes : undefined,
          }
        );
        if (!reason) return { value: todo };
        return 'reason' in resolved ? resolved : fail(reason);
      },
      'outcome',
      'result:outcome'
    )
    .pipe(
      (todo: NeoTodo, input: z.infer<typeof Continue>) =>
        neoTodoFailed(todo)
          ? controls.retry(todo.id, input.message)
          : controls.proceed(todo.id, input.message!),
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof Continue>,
    caller: OperationCaller
  ) => Promise<TodoReceipt | Rejection>;

  const pause: WriteNeoTodoPause = async (request, caller) =>
    writePause ? writePause(request, caller) : present(await edit(request, caller));

  const hold = (superpipe({})('neo.todo.hold') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      async (input: z.infer<typeof Hold>, caller: OperationCaller) => {
        const refused = admitNeoTodoHold(
          input,
          neoTodoHolder(caller),
          input.humanMessage !== undefined &&
            (await inputs.input(caller, input.humanMessage)) !== null
        );
        if (refused) return fail(refused);
        return { value: { todoId: input.todoId, hold: input.reason } };
      },
      ['input', 'caller'],
      'result:outcome'
    )
    .pipe(
      async (request: Parameters<WriteNeoTodoPause>[0], caller: OperationCaller) => {
        const released = await pause(request, caller);
        if (
          !released.ok ||
          !neoTodoResumesWorker(
            request,
            released,
            (todo) =>
              neoTodoCovered(todo, todos.todoCards(todo)) ||
              todos.questionAnswers.pending().some((route) => route.todoId === todo.id)
          )
        )
          return released;
        const resumed = await proceed(
          { todoId: request.todoId, message: NEO_TODO_RESUMED },
          caller
        );
        return resumed.ok
          ? resumed
          : {
              ...released,
              records: [
                ...(released.records ?? []),
                `resume_not_sent: the hold is released, the worker was not sent on: ${resumed.reason}`,
              ],
            };
      },
      ['outcome', 'caller'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof Hold>,
    caller: OperationCaller
  ) => Promise<TodoReceipt | Rejection>;

  const wait = (superpipe({})('neo.todo.wait') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      async (input: WaitRequest) => ({
        ...readNeoTodoWait(
          input,
          packs(),
          input.reason === null
            ? null
            : readNeoWaitPrompt(
                await controls.readWorkerStatus(input.todoId),
                sessions.readLiveStatus(input.todoId)
              )
        ),
        now: Date.now(),
      }),
      'input',
      'facts'
    )
    .pipe(
      (facts: WaitFacts & { now: number }) => admitNeoTodoWait(facts, facts.now),
      'facts',
      'result:outcome'
    )
    .pipe(
      async (request: Parameters<WriteNeoTodoPause>[0]) => {
        const { until, todoId } = request;
        if (!until) return { value: request };
        const wait = packs().find((pack) => pack.id === until.pack)?.todos?.wait;
        const observed = await wait?.read(until, todoId);
        if (!observed) throw new Error('Could not verify the wait condition. Retry the read.');
        if (observed === 'pending') return { value: request };
        if (observed.merged)
          return fail(`wait_already_met: the condition on ${observed.url} has already ended.`);
        return fail(`wait_unavailable: ${observed.url} ${observed.reason}.`);
      },
      'outcome',
      'result:outcome'
    )
    .pipe(pause, ['outcome', 'caller'], 'outcome')
    .endAsync('outcome') as (
    input: z.infer<typeof Wait>,
    caller: OperationCaller
  ) => Promise<TodoReceipt | Rejection>;

  const definitions = [
    defineOperation({
      name: 'neo.todo.add',
      description: neoToolDescription('neo.todo.add'),
      inputSchema: Add,
      resultSchema: TodoResult,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: async (input, caller) => present(await add(input, caller)),
    }),
    defineOperation({
      name: 'neo.todo.edit',
      description: neoToolDescription('neo.todo.edit'),
      inputSchema: Edit,
      resultSchema: TodoResult,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: async (input, caller) => present(await edit(input, caller)),
    }),
    defineOperation({
      name: 'neo.todo.hold',
      description: neoToolDescription('neo.todo.hold'),
      inputSchema: Hold,
      resultSchema: TodoResult,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: hold,
    }),
    defineOperation({
      name: 'neo.todo.wait',
      description: neoToolDescription('neo.todo.wait'),
      inputSchema: Wait,
      resultSchema: TodoResult,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: wait,
    }),
    defineOperation({
      name: 'neo.todo.remove',
      description: neoToolDescription('neo.todo.remove'),
      inputSchema: Remove,
      resultSchema: TodoResult,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: async (input, caller) => present(await remove(input, caller)),
    }),
    defineOperation({
      name: 'neo.todo.continue',
      description: neoToolDescription('neo.todo.continue'),
      inputSchema: Continue,
      resultSchema: TodoResult,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: async (input, caller) => present(await proceed(input, caller)),
    }),
  ];
  return wireNeoTodoAdd(definitions, todos, sessions, controls, packs, project, inputs);
}
