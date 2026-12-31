import { withWorkerStart } from '../work-cleanup/output-lease.ts';
import { workAdapterTraits } from '../../storage/schema/extensions.ts';
import type { Provider } from '@hyperneo/shared/provider';
import { readAccess, UsageBalanceSchema } from '../providers/usage-access.ts';
import type { ModelInfo } from '@hyperneo/shared';
import type { NeoPlanSubject } from '@hyperneo/shared/types/neo-ask';
import { sameEffort } from '@hyperneo/shared/thinking';
import {
  EXCLUSIVE_WORKSPACE_REFUSAL,
  isExclusiveWorkerPath,
} from './exclusive-worker-workspace.ts';
import { neoToolDescription } from '@hyperneo/prompts';
import type { WorkerInput } from '../../storage/repositories/worker-input-worker.ts';
import {
  compactBeforeReuse,
  planCleanWorker,
  type WorkerReuseReason,
} from './worker-compaction.ts';
import { withWorkerProvenance } from './worker-provenance.ts';
import { NEO_WORKER_PERMISSION_MODES, type DriverHealth } from '@hyperneo/shared/types/settings';
import { workerIdentity } from '@hyperneo/shared/types/worker-identity';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import {
  DESKTOP_WORKER_TEMPLATE_KEY,
  withoutDesktopWorkerEffort,
} from '../desktop/worker-profile.ts';
import { RemoteNotSentError } from '../remote-daemons/registry.ts';
import { qualifyRemoteOrigin } from '../mailbox/address.ts';
import { selectMessageOrigin, selectSendOrigin } from '../messaging/message-send.ts';
import {
  replyMessageBodyLength,
  REPLY_ORIGIN_MAX,
  withReplyLine,
  repliesByCommand,
  withReplySender,
} from '../messaging/session-reply.ts';
import {
  defineOperation,
  type OperationCaller,
  type OperationDefinition,
} from '../operations/registry.ts';
import type { NeoDeliveryTarget } from '../neo/driver-work.ts';
import type { RemoteDaemons } from './find-operation.ts';
import { stampWork } from './places.ts';
import { readWorkerFolder, type WorkerFolder, WorkerFolderSchema } from './worker-folder-status.ts';
import { PlanUsageSchema, type PlanUsage } from './claude-login-usage.ts';
import { workStartConfiguration } from './start-configuration.ts';
import { workStartPreparation } from './start-preparation.ts';
import { RemoteControlWorkValueSchema } from './remote-control-state.ts';
import {
  reuseWorkerDecision,
  matchingPreparation,
  type WorkerReuseCandidate,
  type WorkerReuseFacts,
} from './worker-reuse.ts';
import {
  COPILOT_ADAPTER_ID,
  COPILOT_DESKTOP_UNAVAILABLE,
  CopilotClientSchema,
  CopilotStartClientSchema,
  PlaceSchema,
  WorkDetailSchema,
  WorkDeliverySchema,
  WorkInputReceiptSchema,
  WorkRefSchema,
  WorkTurnFactSchema,
  WorkStartedSchema,
  workResultSchema,
  type Rejected,
  type Result,
  type WorkStarted,
  type WorkSummary,
  type WorkAdapter,
  type StartRequest,
  type WorkRef,
  type WorkRejection,
  AdapterIdentitySchema,
  type AdapterIdentity,
} from './types.ts';

type RoutedVerb =
  | 'start'
  | 'rename'
  | 'send'
  | 'steer'
  | 'queue'
  | 'withdraw'
  | 'status'
  | 'turns'
  | 'stop'
  | 'remoteControl'
  | 'archive'
  | 'unarchive';
type Route<Verb extends RoutedVerb> =
  | {
      daemon: string;
      supportsStartPreparation?: boolean;
      identity?: AdapterIdentity;
      copilotClients?: z.infer<typeof CopilotClientSchema>[];
    }
  | {
      local: NonNullable<WorkAdapter[Verb]>;
      supportsStartPreparation?: boolean;
      permissionModes?: WorkAdapter['permissionModes'];
      identity?: AdapterIdentity;
    };
type Gate<Value> = { value: Value } | { reason: Rejected };

export interface WorkSendUncertainty {
  id: string;
  ref: WorkRef;
  from: string;
  detail: string;
  lastCompletion?: number;
}

const WORKER_BUSY_DETAIL = {
  message:
    'This worker is busy with other work. The todo waits in the queue with its reason, and this message goes when the worker is free; do not send it again.',
  instruction:
    'This worker is busy with other work. The todo waits in the queue with its reason, and its existing instruction goes when the worker is free. Your message text was not kept.',
  none: 'This worker is busy with other work, and this todo is not waiting to start, so it cannot queue here. Nothing was queued or sent.',
};

export interface WorkVerbDeps {
  adapters(): readonly WorkAdapter[];
  refreshAdapters?: () => Promise<void>;
  refreshAvailability?: (adapter?: string) => Promise<void>;
  health?: () => Record<string, DriverHealth> | Promise<Record<string, DriverHealth>>;
  usage?: () => Promise<Record<string, PlanUsage>>;
  availableModels?: () => Promise<readonly ModelInfo[]>;
  provider?: (id: string) => Provider | undefined;
  remote: RemoteDaemons;
  daemonName: string;
  qualifyReplyOrigin?: (from: string) => string;
  freeWorkers?: (
    adapter: string,
    todoId?: string,
    sessionId?: string
  ) =>
    | ReadonlySet<string>
    | ReadonlyMap<string, WorkerReuseFacts>
    | Promise<ReadonlySet<string> | ReadonlyMap<string, WorkerReuseFacts>>;
  startedIdentity?: (
    ref: WorkRef
  ) => Promise<{ provider?: string; model?: string; effort?: string } | null>;
  workerCheckout?: (ref: WorkRef) => Promise<string | null>;
  workerTemplate?: (ref: WorkRef) => string | undefined;
  reusePolicy?: (
    adapter: string,
    todoId: string | undefined,
    caller: OperationCaller,
    daemon?: string
  ) => Promise<{ mode: 'long_lived' | 'per_ask' | 'per_todo'; sameMatter: string[] }>;
  roleContext?: (
    todoId: string | undefined,
    adapter: string,
    preparationPack?: string
  ) => Promise<{
    roles: {
      role: string;
      adapter: string;
      id: string;
      model: string | null;
      effort: string | null;
    }[];
    preparations: { id: string; preparation: string | null }[];
    shares: Record<string, { shareWith?: readonly string[] }>;
    perRoundFields: readonly string[];
  }>;
  markUnusable?: (ref: WorkRef, reason: string) => void | Promise<void>;
  warn?: (message: string, error: unknown) => void;
  claimWorker?: (
    ref: WorkRef,
    todoId?: string,
    role?: string,
    model?: string,
    effort?: string,
    shareWith?: readonly string[]
  ) => Promise<boolean>;
  unclaimWorker?: (todoId: string, ref: WorkRef, role?: string) => Promise<void>;
  bindStartedTodo?: (todoId: string, ref: WorkRef) => Promise<void>;
  recordWorkerReuse?: (
    todoId: string,
    value: {
      worker: WorkRef;
      result: 'compacted' | 'fresh';
      reason?: WorkerReuseReason;
      turnId?: string;
    }
  ) => Promise<void>;
  isOpenTodo?: (todoId: string, sessionId: string) => boolean;
  acceptedTodo?: (todoId: string) => boolean;
  noticeReply?: (ref: WorkRef, sessionId: string) => boolean;
  todoWorker?: {
    on(todoId: string, ref: WorkRef): boolean;
    runs?(todoId: string, ref: WorkRef): boolean;
    wait(todoId: string, ref: WorkRef, message: string): Promise<keyof typeof WORKER_BUSY_DETAIL>;
  };
  workInputs?: {
    accept(
      todoId: string | null,
      from: string,
      target: WorkTarget,
      message: string,
      notice?: boolean
    ): Promise<string>;
    recordOutcome(id: string, target: WorkTarget, outcome: StartResult | SendResult): Promise<void>;
    recordFailure(id: string, error: unknown): Promise<void>;
    retarget?(id: string, ref: WorkRef | null): Promise<void>;
  };
  queueInput?: (input: WorkerInput, from: string, caller: OperationCaller) => Promise<string>;
  recordStarted?: (
    ref: WorkRef,
    directory?: string,
    facts?: {
      startedBy: string;
      todoId?: string;
      machine: string;
      folder?: string;
      checkout?: string;
      harness: string;
      provider?: string;
      model?: string;
      effort?: string;
      preparation?: unknown;
      released?: boolean;
      role?: string;
    }
  ) => void | Promise<void>;
  reserveCheckout?: (inputId: string, folder: string) => Promise<void>;
  recordPrepared?: (todoId: string, ref: WorkRef) => Promise<void>;
  reportUncertain?: (report: WorkSendUncertainty) => Promise<void>;
  preparePlanCheck?: (input: StartInput, caller: OperationCaller) => Promise<Gate<StartInput>>;
  startPlace?: (
    input: StartDraft,
    caller: OperationCaller
  ) => Gate<StartInput> | Promise<Gate<StartInput>>;
  syncSessions?: (adapter: string) => void;
}

export const WORK_MESSAGE_MAX = 20_000;
const MessageSchema = z
  .string()
  .trim()
  .min(1)
  .superRefine((message, ctx) => {
    if (replyMessageBodyLength(message) > WORK_MESSAGE_MAX)
      ctx.addIssue({
        code: 'too_big',
        origin: 'string',
        maximum: WORK_MESSAGE_MAX,
        inclusive: true,
      });
  });
const REMOTE_START_TIMEOUT_MS = 360_000;
const REUSE_HOLD_MS = 60_000;
const reuseHolds = new Set<string>();
const REMOTE_SEND_TIMEOUT_MS = 180_000;
const ForwardedOriginSchema = z.string().min(1).max(REPLY_ORIGIN_MAX).optional();

export const WORK_START_EXCLUDE_REFS_MAX = 30;

export const StartWorkInputSchema = z.object({
  matterReuse: z
    .object({
      mode: z.enum(['long_lived', 'per_ask']),
      sameMatter: z.array(z.string().min(1)).nonempty(),
    })
    .optional(),
  todoId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Agents must provide an open todo on an accepted human request.'),
  role: z
    .enum(['do', 'review', 'verify', 'check'])
    .optional()
    .describe('Role on the todo: do, review, verify or check. Defaults to do.'),
  adapter: z.string().min(1),
  copilotClient: CopilotStartClientSchema.optional(),
  place: PlaceSchema.optional(),
  title: z.string().trim().min(1).max(200),
  sessionTitle: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'For a Codex start, set a generic sessionTitle, never the task title. When omitted, the driver assigns the next free generic project name.'
    ),
  message: z.string().trim().min(1).max(100_000),
  excludeRefs: z.array(WorkRefSchema).max(WORK_START_EXCLUDE_REFS_MAX).optional(),
  createFolder: z.boolean().optional(),
  exclusiveWorkspace: z
    .literal(true)
    .optional()
    .describe('Start a new daemon-owned HyperNeo worktree from a source repository.'),
  provenance: z.boolean().optional(),
  preparation: workStartPreparation.schema.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  provider: z.string().trim().min(1).max(200).optional(),
  effort: workStartConfiguration.schema.shape.effort,
  permissionMode: z
    .enum(NEO_WORKER_PERMISSION_MODES)
    .optional()
    .describe(
      'How much the new worker may do without asking. Omitted uses the default. An adapter that cannot apply it refuses the start.'
    ),
  from: ForwardedOriginSchema,
});
export const SendWorkInputSchema = z.object({
  todoId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('The open todo on an accepted human request this send belongs to.'),
  notice: z
    .literal(true)
    .optional()
    .describe('A Neo reply to a session that sent it a message; omit todoId.'),
  ref: WorkRefSchema,
  message: MessageSchema,
  mode: z.enum(['auto', 'steer', 'queue']).optional(),
  idempotencyKey: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('A repeat with the same key does not reach a HyperNeo session twice.'),
  model: z.string().trim().min(1).max(200).optional(),
  provider: z.string().trim().min(1).max(200).optional(),
  effort: workStartConfiguration.schema.shape.effort,
  from: ForwardedOriginSchema,
});
export const WorkRefInputSchema = z.object({ ref: WorkRefSchema });
const TurnCursorSchema = z.object({
  seq: z.number().int().nonnegative(),
  consumed: z.number().int().nonnegative(),
});
const isTurnCursor = (cursor: string) => {
  try {
    return TurnCursorSchema.safeParse(JSON.parse(cursor)).success;
  } catch {
    return false;
  }
};
const WorkTurnsInputSchema = z.object({
  ref: WorkRefSchema,
  cursor: z.string().min(1).max(200).refine(isTurnCursor).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
const WorkTurnsResultSchema = workResultSchema(z.object({ turns: z.array(WorkTurnFactSchema) }));
const WithdrawWorkInputSchema = z.object({
  ref: WorkRefSchema,
  queuedSubmissionId: z.string().min(1).max(500),
  from: ForwardedOriginSchema,
});
const WithdrawWorkResultSchema = workResultSchema(
  z.object({
    queuedSubmissionId: z.string().min(1),
    withdrawn: z.boolean(),
    reason: z.literal('not_queued').optional(),
  })
);
export const WorkStatusInputSchema = z.object({
  ref: WorkRefSchema,
  since: z.number().int().min(0).optional(),
  receipt: WorkInputReceiptSchema.optional(),
});

const startResult = workResultSchema(WorkStartedSchema);
export const StartWorkResultSchema = z.discriminatedUnion('ok', [
  startResult.options[0].extend({
    pendingReuse: z.object({ turnId: z.string().optional() }).optional(),
  }),
  startResult.options[1].extend({
    waitingFor: z.string().optional(),
    prepared: z
      .object({ ref: WorkRefSchema })
      .optional()
      .describe('The session a refused start left behind; it is archived with its todo.'),
  }),
]);
export const SendWorkResultSchema = workResultSchema(WorkDeliverySchema);
export const WorkStatusResultSchema = workResultSchema(WorkDetailSchema);
export const WorkFolderResultSchema = workResultSchema(WorkerFolderSchema);
export const StopWorkResultSchema = workResultSchema(z.object({ stopped: z.boolean() }));
export const RemoteControlWorkResultSchema = workResultSchema(RemoteControlWorkValueSchema);
const RenameWorkInputSchema = z.object({
  ref: WorkRefSchema,
  title: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u, 'Use a single-line plain text title.'),
});
const RenameWorkResultSchema = workResultSchema(
  z.object({ renamed: z.literal(true), title: z.string() })
);
type RenameInput = z.infer<typeof RenameWorkInputSchema>;

const RoutedCapabilitySchema = z.enum([
  'rename',
  'find',
  'start',
  'send',
  'steer',
  'queue',
  'withdraw',
  'status',
  'turns',
  'stop',
  'archive',
  'unarchive',
]);

export const WorkDriverHealthSchema = z.object({
  status: z.enum(['ok', 'degraded', 'unavailable']),
  reason: z.string(),
  clientVersions: z.record(z.string(), z.string()),
  checkedAt: z.number(),
  unverifiedVersion: z.boolean(),
  verifiedVersions: z.record(z.string(), z.string()).optional(),
  verifiedAt: z.number().optional(),
  verifiedJourney: z.string().optional(),
  limitedUntil: z.number().optional(),
});

export const WorkAdaptersResultSchema = workResultSchema(
  z.array(
    z.object({
      id: z.string(),
      displayName: z.string().optional(),
      copilotClients: z.array(CopilotClientSchema).optional(),
      supportsStartPreparation: z.boolean().optional(),
      capabilities: z.array(RoutedCapabilitySchema),
      steerBehavior: z.literal('best_effort').optional(),
      identity: AdapterIdentitySchema.optional(),
      health: WorkDriverHealthSchema.optional(),
      usage: PlanUsageSchema.optional(),
      providers: z
        .array(
          z.object({
            provider: z.string(),
            availability: z.enum([
              'ready',
              'not signed in',
              'not configured',
              'availability unknown',
            ]),
            windows: z
              .array(
                z.object({
                  label: z.string(),
                  used: z.number(),
                  limit: z.number(),
                  resetAt: z.string().nullable(),
                })
              )
              .optional(),
            balances: z.array(UsageBalanceSchema).optional(),
          })
        )
        .optional(),
      startModels: z
        .array(
          z.object({
            id: z.string(),
            provider: z.string(),
            efforts: z.array(z.string()),
            tier: z.enum(['cheap', 'standard', 'strong']).optional(),
            isDefault: z.boolean().optional(),
          })
        )
        .optional(),
      unsupportedCapabilities: z.partialRecord(RoutedCapabilitySchema, z.string()).optional(),
    })
  )
);

type StartDraft = z.infer<typeof StartWorkInputSchema>;
type StartInput = StartDraft & { place: z.infer<typeof PlaceSchema> } & Pick<
    StartRequest,
    'inPlace' | 'prepareFolder'
  > & { planStepIds?: string[]; planSubject?: NeoPlanSubject };
type SendInput = z.infer<typeof SendWorkInputSchema>;
type WorkTarget = NeoDeliveryTarget;
type RefInput = z.infer<typeof WorkRefInputSchema>;
type StatusInput = z.infer<typeof WorkStatusInputSchema>;
type StartResult = z.infer<typeof StartWorkResultSchema>;
type SendResult = z.infer<typeof SendWorkResultSchema>;
type StatusResult = z.infer<typeof WorkStatusResultSchema>;
type StopResult = z.infer<typeof StopWorkResultSchema>;

function ownedTodoId(
  input: StartInput,
  caller: OperationCaller,
  deps: WorkVerbDeps
): string | undefined {
  return input.todoId &&
    (caller.source === 'internal' ||
      (!!caller.sessionId && deps.isOpenTodo?.(input.todoId, caller.sessionId)))
    ? input.todoId
    : undefined;
}

const manualTodoStart = (
  outcome: StartResult,
  input: StartInput,
  caller: OperationCaller,
  deps: WorkVerbDeps
) =>
  outcome.ok && caller.source !== 'internal' && (input.role ?? 'do') === 'do'
    ? ownedTodoId(input, caller, deps)
    : undefined;

function neoTodoRecords(
  input: StartDraft | QueuedInput,
  caller: OperationCaller,
  deps: WorkVerbDeps
): string[] {
  return !('message' in input) ||
    caller.role !== 'neo' ||
    caller.source === 'internal' ||
    (input.todoId && caller.sessionId && deps.isOpenTodo?.(input.todoId, caller.sessionId))
    ? []
    : [
        'todo_required: this work has no todo belonging to an open ask owned by this session. Recorded without blocking delivery. Use neo.todo.add or reference an open todoId to track it.',
      ];
}

function requireSendPurpose<Value>(
  input: QueuedInput,
  caller: OperationCaller,
  route: Value,
  deps: WorkVerbDeps
): Gate<Value> {
  const named =
    'message' in input &&
    !!input.todoId &&
    (caller.source === 'internal' ||
      (!!caller.sessionId && deps.isOpenTodo?.(input.todoId, caller.sessionId)));
  return 'message' in input && caller.role === 'neo' && (input.notice ? !!input.todoId : !named)
    ? {
        reason: {
          ok: false,
          reason: 'todo_required',
          detail:
            'A Neo send must name an open todo of this session or set notice: true, not both.',
          notSent: true,
        },
      }
    : { value: route };
}

function workSourceFacts(
  input: StartDraft | QueuedInput,
  caller: OperationCaller,
  deps: WorkVerbDeps
) {
  const agent = caller.source === 'mcp' && caller.device?.kind !== 'daemon';
  if (!agent || !('message' in input)) return { required: false, todo: false, notice: false };
  return {
    required: true,
    todo:
      !!input.todoId &&
      !!deps.acceptedTodo?.(input.todoId) &&
      (caller.role !== 'neo' ||
        (!!caller.sessionId && !!deps.isOpenTodo?.(input.todoId, caller.sessionId))),
    notice: !!(
      'ref' in input &&
      input.notice &&
      !input.todoId &&
      caller.role === 'neo' &&
      caller.sessionId &&
      deps.noticeReply?.(input.ref, caller.sessionId)
    ),
  };
}

function requireWorkSource<Value>(
  facts: ReturnType<typeof workSourceFacts>,
  value: Value
): Gate<Value> {
  return !facts.required || facts.todo || facts.notice
    ? { value }
    : {
        reason: reject(
          'todo_required',
          'Work needs a todo on an accepted human request; notices may only reply to a session that messaged Neo.',
          true
        ),
      };
}

export const isBusyWork = (status: string | undefined) =>
  status === 'running' || status === 'queued';

const isBusyRefusal = (status: StatusResult | null | undefined) =>
  !!status && !status.ok && status.reason === 'busy';

async function requireFreeWorker<Value>(
  input: QueuedInput,
  caller: OperationCaller,
  route: Value,
  deps: WorkVerbDeps
): Promise<{ value: Value } | { reason: SendResult }> {
  const todoId = 'message' in input && caller.role === 'neo' ? input.todoId : undefined;
  const queue = deps.todoWorker;
  if (
    !todoId ||
    !queue ||
    workAdapterTraits(input.ref.adapter).directInput ||
    queue.on(todoId, input.ref)
  )
    return { value: route };
  const status = await routeStatus(input, deps);
  if ('reason' in status) return { value: route };
  const worker = await readWorkStatus(status.value, { ref: input.ref }, deps);
  if (!isBusyRefusal(worker) && !(worker.ok && isBusyWork(worker.value.status)))
    return { value: route };
  const queued = await queue.wait(todoId, input.ref, (input as SendInput).message);
  return { reason: reject('worker_busy', WORKER_BUSY_DETAIL[queued], true) };
}

const workTarget = (input: StartInput | SendInput): WorkTarget =>
  'ref' in input
    ? { verb: 'send', ref: input.ref }
    : {
        verb: 'start',
        ...(input.planStepIds
          ? { planStepIds: input.planStepIds, planSubject: input.planSubject }
          : {}),
        ...(input.place.daemon && (input.role ?? 'do') === 'do' ? { role: 'do' as const } : {}),
        adapter: input.adapter,
        place: input.place,
        ...(input.createFolder === undefined ? {} : { createFolder: input.createFolder }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.effort === undefined ? {} : { effort: input.effort }),
      };

const acceptWorkInput = (
  input: StartInput | QueuedInput,
  from: string,
  caller: OperationCaller,
  deps: WorkVerbDeps,
  records: string[] = []
) =>
  'message' in input && caller.role === 'neo'
    ? deps.workInputs?.accept(
        records.length ? null : (input.todoId ?? null),
        from,
        workTarget(input),
        input.message,
        'notice' in input ? input.notice : undefined
      )
    : undefined;

async function recordThrownWork<T>(
  work: () => Promise<T>,
  inputId: string | undefined,
  deps: WorkVerbDeps
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (inputId) await deps.workInputs?.recordFailure(inputId, error);
    throw error;
  }
}

async function recordWorkOutcome<T extends StartResult | QueuedResult>(
  inputId: string | undefined,
  input: StartInput | QueuedInput,
  outcome: T,
  deps: WorkVerbDeps
): Promise<T> {
  if (inputId)
    await deps.workInputs?.recordOutcome(
      inputId,
      workTarget(input as StartInput | SendInput),
      outcome as StartResult | SendResult
    );
  return outcome;
}

export function syncLocalSessions<T extends { ok: boolean }>(
  outcome: T,
  ref: WorkRef | undefined,
  deps: WorkVerbDeps
): T {
  if (outcome.ok && ref && !ref.daemon) deps.syncSessions?.(ref.adapter);
  return outcome;
}

function withTodoRecords<T>(outcome: Result<T>, records: string[]): Result<T> {
  return outcome.ok && records.length
    ? { ...outcome, records: [...(outcome.records ?? []), ...records] }
    : outcome;
}

function qualifyWorkOrigin(from: string, deps: WorkVerbDeps): string {
  return deps.qualifyReplyOrigin?.(from) ?? qualifyRemoteOrigin(from, deps.daemonName);
}

export function workReplyInput<
  T extends StartInput | SendInput | z.infer<typeof WithdrawWorkInputSchema>,
>(input: T, from: string, caller: OperationCaller, deps: WorkVerbDeps): T {
  const adapter = 'adapter' in input ? input.adapter : input.ref.adapter;
  if (!('message' in input) || caller.role !== 'neo' || !repliesByCommand(adapter)) return input;
  const remote = 'place' in input ? input.place.daemon : input.ref.daemon;
  return {
    ...input,
    message: withReplyLine(
      input.message,
      remote ? qualifyWorkOrigin(from, deps) : from,
      'cli',
      'ref' in input ? `${adapter}:${input.ref.id}` : undefined
    ),
  };
}

export function reject(reason: WorkRejection, detail: string, notSent?: true): Rejected {
  return { ok: false, reason, detail, ...(notSent ? { notSent } : {}) };
}

export function pickRoute<Verb extends RoutedVerb>(
  verb: Verb,
  target: { adapter: string; daemon?: string },
  adapters: readonly WorkAdapter[]
): Gate<Route<Verb>> {
  if (target.daemon) return { value: { daemon: target.daemon } };
  const adapter = adapters.find((candidate) => candidate.id === target.adapter);
  if (!adapter) {
    return {
      reason: reject(
        'unknown_adapter',
        `No adapter named ${target.adapter} here. Adapters here: ${adapters.map((candidate) => candidate.id).join(', ')}.`
      ),
    };
  }
  const local = adapter[verb];
  if (!local || !adapter.capabilities.includes(verb)) {
    return {
      reason: reject(
        verb === 'rename' ? 'not_supported' : 'unsupported',
        adapter.unsupportedCapabilities?.[verb] ??
          (verb === 'rename'
            ? `The ${adapter.id} adapter has no supported rename API.`
            : `The ${adapter.id} adapter cannot ${verb} work.`)
      ),
    };
  }
  return {
    value: {
      local,
      identity: adapter.identity,
      supportsStartPreparation: adapter.supportsStartPreparation,
      permissionModes: adapter.permissionModes,
    },
  };
}

async function readRemoteAdapter(
  route: Route<'start'>,
  input: StartInput,
  deps: WorkVerbDeps
): Promise<Gate<Route<'start'>>> {
  if (!('daemon' in route)) return { value: route };
  const catalog = await listWorkAdapters({ daemon: route.daemon }, deps);
  if (!catalog.ok) return { reason: { ...catalog, notSent: true } };
  const entry = catalog.value.find(({ id }) => id === input.adapter);
  return {
    value: {
      daemon: route.daemon,
      identity: entry?.identity,
      supportsStartPreparation: entry?.supportsStartPreparation,
      copilotClients: entry?.copilotClients,
    },
  };
}

function admitRemoteStartIdentity(route: Route<'start'>, input: StartInput): Gate<Route<'start'>> {
  return !('daemon' in route) || route.identity
    ? { value: route }
    : {
        reason: reject(
          'unsupported_model',
          `${route.daemon} does not advertise provider, model and effort facts for ${input.adapter}; update that HyperNeo server or choose another adapter.`,
          true
        ),
      };
}

function usesDesktopWorkerSettings(input: StartInput, caller: OperationCaller): boolean {
  return (
    caller.source === 'internal' &&
    caller.workerTemplate === DESKTOP_WORKER_TEMPLATE_KEY &&
    input.adapter === 'hyperneo' &&
    !input.place.daemon
  );
}

export function requireStartIdentity(
  route: Route<'start'>,
  input: StartInput,
  desktop: boolean
): Gate<Route<'start'>> {
  if (!route.identity || desktop) return { value: route };
  const gated = workStartConfiguration.requireIdentity(input, {
    fixedProvider: route.identity.fixedProvider,
    configurable: route.identity.configurable,
  });
  return 'ok' in gated ? { reason: reject(gated.reason, gated.detail) } : { value: route };
}

export function admitRemoteCaller<Verb extends RoutedVerb>(
  route: Route<Verb>,
  caller: OperationCaller
): Gate<Route<Verb>> {
  if (!('daemon' in route) || caller.source !== 'mcp' || caller.role === 'neo') {
    return { value: route };
  }
  return {
    reason: reject(
      'unsupported',
      `Only Neo or the user can change work on another daemon (${route.daemon}).`
    ),
  };
}

function localRef(ref: WorkRef): WorkRef {
  return { adapter: ref.adapter, id: ref.id };
}

const REMOTE_USAGE_TIMEOUT_MS = 45_000;

export function remoteDesktopWorkTimeout(adapter: string): number | undefined {
  return adapter === 'antigravity-desktop' || adapter === COPILOT_ADAPTER_ID ? 60_000 : undefined;
}

export function remoteSessionLifecycleTimeout(adapter: string): number | undefined {
  return adapter === 'claude-desktop' ? 480_000 : remoteDesktopWorkTimeout(adapter);
}

export async function forwardWork<Result>(
  daemon: string,
  name: string,
  input: unknown,
  schema: z.ZodType<Result>,
  remote: RemoteDaemons,
  timeoutMs?: number
): Promise<Result | Rejected> {
  try {
    const reply = schema.safeParse(
      await remote.invoke(daemon, name, input, timeoutMs ? { timeoutMs } : undefined)
    );
    return reply.success ? reply.data : reject('unreachable', `${daemon} sent an unusable reply.`);
  } catch (error) {
    return reject(
      'unreachable',
      error instanceof Error ? error.message : String(error),
      error instanceof RemoteNotSentError ? true : undefined
    );
  }
}

export function annotateUnreachable(rejected: Rejected, hint: string): Rejected {
  return rejected.reason === 'unreachable' && !rejected.notSent
    ? { ...rejected, detail: `${rejected.detail} ${hint}` }
    : rejected;
}

export async function pickAvailableRoute<Verb extends RoutedVerb>(
  verb: Verb,
  target: { adapter: string; daemon?: string },
  deps: WorkVerbDeps
): Promise<Gate<Route<Verb>>> {
  if (
    !target.daemon &&
    !(target.adapter === COPILOT_ADAPTER_ID && (verb === 'status' || verb === 'turns'))
  )
    await deps.refreshAvailability?.(target.adapter);
  return pickRoute(verb, target, deps.adapters());
}

export async function routeStart(
  input: StartInput,
  deps: WorkVerbDeps
): Promise<Gate<Route<'start'>>> {
  if (input.copilotClient !== undefined && input.adapter !== COPILOT_ADAPTER_ID)
    return {
      reason: reject('unsupported', 'Client selection is only available for Copilot.', true),
    };
  const route = await pickAvailableRoute(
    'start',
    { adapter: input.adapter, daemon: input.place.daemon },
    deps
  );
  if ('reason' in route && input.copilotClient === 'desktop')
    return { reason: reject('unreachable', COPILOT_DESKTOP_UNAVAILABLE, true) };
  return route;
}

function admitRemoteCopilotStart(route: Route<'start'>, input: StartInput): Gate<Route<'start'>> {
  if (!('daemon' in route) || !input.copilotClient || input.copilotClient === 'auto')
    return { value: route };
  if (!route.copilotClients)
    return {
      reason: reject(
        'unsupported',
        'The selected HyperNeo server cannot verify Copilot client selection.',
        true
      ),
    };
  if (!route.copilotClients.includes(input.copilotClient))
    return {
      reason: reject(
        'unreachable',
        input.copilotClient === 'desktop'
          ? COPILOT_DESKTOP_UNAVAILABLE
          : 'Copilot CLI is unavailable on the selected machine.',
        true
      ),
    };
  return { value: route };
}

function admitPermissionMode(route: Route<'start'>, input: StartInput): Gate<Route<'start'>> {
  const mode = input.permissionMode;
  if (!mode || ('local' in route && route.permissionModes?.includes(mode))) return { value: route };
  return {
    reason: reject(
      'unsupported',
      `The ${input.adapter} adapter${'daemon' in route ? ` on ${route.daemon}` : ''} cannot start work in permission mode ${mode}.`,
      true
    ),
  };
}

function supportsExclusiveWorkspace(input: StartInput, desktop: boolean): boolean {
  return (
    input.adapter === 'hyperneo' &&
    !desktop &&
    !input.preparation &&
    !input.createFolder &&
    !input.inPlace &&
    !input.prepareFolder &&
    !input.planStepIds
  );
}

async function admitStartWorkspace(
  route: Route<'start'>,
  input: StartInput,
  desktop: boolean
): Promise<Gate<Route<'start'>>> {
  if ('local' in route && input.place.folder && (await isExclusiveWorkerPath(input.place.folder)))
    return { reason: reject('invalid_place', EXCLUSIVE_WORKSPACE_REFUSAL, true) };
  if (
    input.exclusiveWorkspace &&
    (!('local' in route) || !supportsExclusiveWorkspace(input, desktop))
  )
    return {
      reason: reject('unsupported', 'Exclusive work needs a new local HyperNeo worktree.', true),
    };
  return { value: route };
}

function startedFacts(
  started: WorkStarted,
  { ok }: Result<WorkStarted>,
  { identity }: Route<'start'>,
  input: StartInput,
  startedBy: string,
  owned: boolean
) {
  const chosen = identity?.configurable === false ? input : undefined;
  return {
    startedBy,
    todoId: input.todoId,
    machine: started.execution?.machine ?? started.place.machine,
    folder: started.execution?.directory ?? started.checkout ?? started.place.folder,
    checkout: started.checkout,
    harness: started.ref.adapter,
    provider: (chosen && (chosen.provider ?? identity?.fixedProvider)) ?? started.provider,
    model: chosen?.model ?? started.model,
    effort: chosen?.effort ?? started.effort,
    preparation: input.preparation,
    ...(ok ? owned && { role: input.role ?? 'do' } : { released: true }),
  };
}

const recordStart = (superpipe({})('work.start.record') as PipelineAPI)
  .input(['result', 'route', 'input', 'from', 'owned', 'record'])
  .pipe(
    (result: Result<WorkStarted>, record: WorkVerbDeps['recordStarted']) => {
      const started = result.ok ? result.value : result.prepared;
      return started && record ? { value: started } : { reason: undefined };
    },
    ['result', 'record'],
    'result:started'
  )
  .pipe(startedFacts, ['started', 'result', 'route', 'input', 'from', 'owned'], 'facts')
  .pipe(
    (
      { ref, execution }: WorkStarted,
      facts: ReturnType<typeof startedFacts>,
      record: NonNullable<WorkVerbDeps['recordStarted']>
    ) => record(ref, execution?.directory, facts),
    ['started', 'facts', 'record']
  )
  .endAsync() as (
  result: Result<WorkStarted>,
  route: Route<'start'>,
  input: StartInput,
  from: string,
  owned: boolean,
  record: WorkVerbDeps['recordStarted']
) => Promise<void>;

export async function startWork(
  route: Route<'start'>,
  input: StartInput,
  from: string,
  caller: OperationCaller,
  deps: WorkVerbDeps,
  inputId?: string
): Promise<StartResult> {
  if ('local' in route) {
    const request =
      input.provenance && !['hyperneo', 'codex-desktop', 'claude-desktop'].includes(input.adapter)
        ? {
            ...input,
            message: withWorkerProvenance(input.message, {
              model: null,
              effort: null,
              harness: input.adapter,
            }),
            provenance: false,
          }
        : input;
    const owned = !!ownedTodoId(input, caller, deps);
    const reserve = deps.reserveCheckout;
    const reserveCheckout =
      inputId && owned && caller.source === 'internal' && (input.role ?? 'do') === 'do' && reserve
        ? (folder: string) => reserve(inputId, folder)
        : undefined;
    const preferExclusive =
      owned &&
      !input.exclusiveWorkspace &&
      supportsExclusiveWorkspace(input, usesDesktopWorkerSettings(input, caller));
    let provisional: WorkStarted | undefined;
    const beforeHandoff = async (value: WorkStarted) => {
      await recordStart({ ok: true, value }, route, input, from, false, deps.recordStarted);
      provisional = value;
    };
    const result = await route.local(
      {
        ...request,
        ...(reserveCheckout && { reserveCheckout }),
        ...(preferExclusive && { exclusiveWorkspace: 'auto' as const }),
      },
      { from, caller, beforeHandoff }
    );
    if (!provisional || owned || !result.ok) {
      const final = provisional && !result.ok ? { ...result, prepared: provisional } : result;
      await recordStart(final, route, input, from, owned, deps.recordStarted);
    }
    return result;
  }
  const { daemon: _daemon, ...place } = input.place;
  const { planStepIds, planSubject: _planSubject, matterReuse: _reuse, ...forwarded } = input;
  const todoId = ownedTodoId(input, caller, deps);
  const policy =
    todoId &&
    caller.role === 'neo' &&
    !planStepIds &&
    !caller.workerTemplate &&
    place.folder &&
    !input.createFolder
      ? await deps.reusePolicy?.(input.adapter, todoId, caller, route.daemon)
      : undefined;
  const reuse =
    policy && policy.mode !== 'per_todo' && policy.sameMatter.length ? policy : undefined;
  const request = {
    ...forwarded,
    place,
    ...(input.excludeRefs
      ? {
          excludeRefs: input.excludeRefs
            .filter((ref) => ref.daemon === route.daemon)
            .map(({ daemon: _daemon, ...ref }) => ref),
        }
      : {}),
    from: qualifyWorkOrigin(from, deps),
  };
  const start = (matterReuse?: typeof reuse) =>
    forwardWork(
      route.daemon,
      'work.start',
      matterReuse ? { ...request, matterReuse } : request,
      StartWorkResultSchema,
      deps.remote,
      REMOTE_START_TIMEOUT_MS
    );
  let result = await start(reuse);
  if (
    !result.ok &&
    result.reason === 'worker_busy' &&
    result.notSent &&
    'waitingFor' in result &&
    result.waitingFor &&
    todoId &&
    reuse?.mode === 'per_ask' &&
    reuse.sameMatter.includes(result.waitingFor)
  ) {
    const worker = { adapter: input.adapter, daemon: route.daemon, id: result.waitingFor };
    const queued = (await deps.todoWorker?.wait(todoId, worker, input.message)) ?? 'none';
    if (queued !== 'none') return reject('worker_busy', WORKER_BUSY_DETAIL[queued], true);
    result = closedTodoRefusal(todoId, caller, deps) ?? (await start());
  }
  if (result.ok && result.pendingReuse) {
    const worker = stampWork(result.value, route.daemon);
    const { ref } = worker;
    if (!todoId || ref.adapter !== input.adapter || !reuse?.sameMatter.includes(ref.id))
      return reject('unreachable', 'The host selected an unexpected worker.', true);
    await deps.recordWorkerReuse?.(todoId, {
      worker: ref,
      result: 'compacted',
      ...result.pendingReuse,
    });
    if (inputId) await deps.workInputs?.retarget?.(inputId, ref);
    const closed = closedTodoRefusal(todoId, caller, deps);
    if (closed) {
      if (inputId) await deps.workInputs?.retarget?.(inputId, null);
      return closed;
    }
    const message = reuseMessage(input, request.from, ref, worker);
    const sent = await sendWork(route, { ref, message }, from, caller, deps);
    if (sent.ok) return reusedWork(worker, sent.value);
    if (!canReplaceWorker(sent)) return sent;
    if (inputId) await deps.workInputs?.retarget?.(inputId, null);
    result = closedTodoRefusal(todoId, caller, deps) ?? (await start());
  }
  if (result.ok) return { ...result, value: stampWork(result.value, route.daemon) };
  const { prepared, ...refused } = result;
  if (prepared) {
    const ref = { ...prepared.ref, daemon: route.daemon };
    if (todoId) await deps.recordPrepared?.(todoId, ref);
    return { ...refused, prepared: { ref } };
  }
  return annotateUnreachable(
    refused,
    'The work may still have started there; check work.find before starting it again.'
  );
}

function matchesRequested(
  requested: z.infer<typeof workStartConfiguration.schema> & { provider?: string },
  identity: { provider?: string; model?: string; effort?: string } | null,
  adapter: string
): boolean {
  return (
    !!identity &&
    (requested.provider === undefined || requested.provider === identity.provider) &&
    (adapter !== 'hyperneo' ||
      requested.effort === undefined ||
      sameEffort(requested.effort, identity.effort, adapter)) &&
    workStartConfiguration.confirm(
      adapter === 'hyperneo' ? { model: requested.model } : requested,
      {
        ...(identity.model ? { model: identity.model } : {}),
        ...(identity.effort ? { effort: identity.effort } : {}),
      }
    ).ok
  );
}

type WorkIdentity = { provider?: string; model?: string; effort?: string };

function decideRecordedIdentity(
  ref: WorkRef,
  adapter: WorkAdapter['identity'],
  record: WorkIdentity | null,
  status: WorkIdentity | null
): { identity: WorkIdentity | null; missing?: string } {
  if (adapter?.configurable !== false)
    return {
      identity:
        status && adapter?.fixedProvider
          ? { ...status, provider: status.provider ?? adapter.fixedProvider }
          : status,
    };
  const known = { ...record };
  const gaps = (['provider', 'model', 'effort'] as const).filter((field) => !known[field]);
  if (!gaps.length) return { identity: known };
  if (gaps.length < 3)
    return {
      identity: known,
      missing: `identity_required: incomplete recorded identity for ${ref.adapter}:${ref.id} (missing: ${gaps.join(', ')}); start a fresh worker`,
    };
  if (status?.model && status.effort)
    return {
      identity: {
        ...(adapter.fixedProvider ? { provider: adapter.fixedProvider } : {}),
        model: status.model,
        effort: status.effort,
      },
    };
  return {
    identity: null,
    missing: `identity_required: no recorded identity for ${ref.adapter}:${ref.id}; start a fresh worker`,
  };
}

async function recordedIdentity(
  adapter: WorkAdapter,
  ref: WorkRef,
  status: WorkIdentity | null,
  deps: WorkVerbDeps
) {
  return decideRecordedIdentity(
    ref,
    adapter.identity,
    adapter.identity?.configurable === false ? ((await deps.startedIdentity?.(ref)) ?? null) : null,
    status
  );
}

type RequestedIdentity = Parameters<typeof matchesRequested>[0];

function identityMatches(
  requested: RequestedIdentity,
  decided: Awaited<ReturnType<typeof recordedIdentity>>,
  adapter: string
) {
  return !decided.missing && matchesRequested(requested, decided.identity, adapter);
}

function knownMismatch(requested: RequestedIdentity, known: WorkIdentity | null) {
  return (['provider', 'model', 'effort'] as const).some(
    (field) => !!known?.[field] && !!requested[field] && known[field] !== requested[field]
  );
}

async function requireSendIdentity<Value>(
  input: QueuedInput,
  caller: OperationCaller,
  route: Value,
  deps: WorkVerbDeps
): Promise<{ value: Value } | { reason: SendResult }> {
  const adapter = deps.adapters().find((candidate) => candidate.id === input.ref.adapter);
  if (
    !('message' in input) ||
    caller.role !== 'neo' ||
    !input.todoId ||
    input.ref.daemon ||
    !adapter?.identity ||
    deps.todoWorker?.runs?.(input.todoId, input.ref)
  )
    return { value: route };
  const gated = workStartConfiguration.requireIdentity(
    { ...input, adapter: adapter.id },
    adapter.identity
  );
  if ('ok' in gated) return { reason: reject(gated.reason, gated.detail, true) };
  const configured = await adapter.resolveStartConfiguration?.({
    place: { machine: deps.daemonName, name: input.ref.id },
    title: input.ref.id,
    message: input.message,
    ...gated,
  });
  if (configured && !configured.ok) return { reason: { ...configured, notSent: true } };
  const status = await adapter.status?.(input.ref).catch(() => null);
  const seen = await recordedIdentity(adapter, input.ref, status?.ok ? status.value : null, deps);
  const requested = { ...gated, ...configured?.value };
  if (identityMatches(requested, seen, adapter.id)) return { value: route };
  return {
    reason: reject(
      'identity_required',
      seen.missing && !knownMismatch(requested, seen.identity)
        ? seen.missing
        : `identity_required: ${adapter.id}:${input.ref.id} does not run provider ${gated.provider}, model ${gated.model}, effort ${gated.effort}; start a fresh worker for new todo work.`,
      true
    ),
  };
}

/** @public */
export async function reuseIdleWorker(
  route: Route<'start'>,
  input: StartInput,
  from: string,
  caller: OperationCaller,
  deps: WorkVerbDeps,
  inputId?: string
): Promise<StartResult | null> {
  if (caller.role === 'neo') return selectIdleWorker(route, input, from, caller, deps, inputId);
  const { matterReuse, todoId } = input;
  if (caller.source !== 'rpc' || caller.device?.kind !== 'daemon' || !matterReuse || !todoId)
    return null;

  let waitingFor: string | undefined;
  const { roleContext } = deps;
  const host: WorkVerbDeps = {
    ...deps,
    reusePolicy: async () => matterReuse,
    roleContext: roleContext && ((_, adapter, pack) => roleContext(undefined, adapter, pack)),
    freeWorkers: async (adapter) => {
      const free = await deps.freeWorkers?.(adapter);
      const ranked = new Map<string, WorkerReuseFacts>();
      matterReuse.sameMatter.forEach((id, index) => {
        if (free?.has(id)) ranked.set(id, { sameMatterAt: -index, settledAt: null });
      });
      return ranked;
    },
    claimWorker: async (ref) => (await deps.freeWorkers?.(ref.adapter))?.has(ref.id) ?? false,
    unclaimWorker: undefined,
    recordWorkerReuse: undefined,
    todoWorker: {
      on: () => false,
      wait: async (_, ref) => {
        waitingFor = ref.id;
        return 'instruction';
      },
    },
  };
  const result = await selectIdleWorker(route, input, from, caller, host, undefined, todoId);
  return result && !result.ok ? { ...result, waitingFor } : result;
}

function closedTodoRefusal(
  todoId: string | undefined,
  caller: OperationCaller,
  deps: WorkVerbDeps
) {
  return todoId && caller.sessionId && deps.isOpenTodo?.(todoId, caller.sessionId) === false
    ? reject('todo_required', 'This todo closed before its worker was messaged.', true)
    : null;
}

function reuseMessage(
  input: StartInput,
  from: string,
  ref: WorkRef,
  identity: WorkIdentity | null
) {
  const addressed = withReplySender(input.message, from, `${ref.adapter}:${ref.id}`);
  return input.provenance
    ? withWorkerProvenance(addressed, {
        model: identity?.model ?? null,
        effort: identity?.effort ?? null,
        harness: ref.adapter,
      })
    : addressed;
}

function reusedWork(work: WorkSummary, delivery: z.infer<typeof WorkDeliverySchema>): StartResult {
  return {
    ok: true,
    value: {
      ...work,
      ...(delivery.receipt ? { receipt: delivery.receipt } : {}),
      delivery,
      reused: true,
    },
  };
}

const canReplaceWorker = (sent: Rejected) =>
  sent.notSent || sent.reason === 'not_open' || sent.reason === 'not_found';

async function selectIdleWorker(
  route: Route<'start'>,
  input: StartInput,
  from: string,
  caller: OperationCaller,
  deps: WorkVerbDeps,
  inputId?: string,
  relayedTodoId?: string
): Promise<StartResult | null> {
  const todoId = relayedTodoId ?? ownedTodoId(input, caller, deps);
  const folder = input.place.folder;
  const requestedAdapter = deps.adapters().find((candidate) => candidate.id === input.adapter);
  if (
    !('local' in route) ||
    !folder ||
    !requestedAdapter?.send ||
    input.createFolder ||
    input.permissionMode ||
    (input.copilotClient !== undefined && input.copilotClient !== 'auto')
  )
    return null;
  const role = input.role ?? 'do';
  let adapter = requestedAdapter;
  let context = todoId
    ? await deps.roleContext?.(todoId, adapter.id, input.preparation?.pack)
    : undefined;
  if (input.preparation && !context) return null;
  const assigned = context?.roles.find((row) => row.role === role);
  const workerTemplate = caller.source === 'internal' ? caller.workerTemplate : undefined;
  if (!workerTemplate && todoId && assigned && assigned.adapter !== adapter.id) {
    const priorAdapter = deps.adapters().find((candidate) => candidate.id === assigned.adapter);
    const priorContext = await deps.roleContext?.(
      todoId,
      assigned.adapter,
      input.preparation?.pack
    );
    const preparation = priorContext?.preparations.find((entry) => entry.id === assigned.id);
    if (
      priorAdapter?.send &&
      priorContext &&
      preparation &&
      matchingPreparation(preparation.preparation, input.preparation, priorContext.perRoundFields)
    ) {
      const status = await priorAdapter.status?.({ adapter: assigned.adapter, id: assigned.id });
      if (
        status &&
        !status.ok &&
        status.reason !== 'not_found' &&
        status.reason !== 'not_open' &&
        status.reason !== 'busy'
      )
        return status;
      if (status?.ok || isBusyRefusal(status)) {
        adapter = priorAdapter;
        context = priorContext;
      }
    }
  }
  const matches = (id: string) => {
    const entry = context?.preparations.find((item) => item.id === id);
    return (
      deps.workerTemplate?.({ adapter: adapter.id, id }) === workerTemplate &&
      (!context ||
        (!!entry &&
          matchingPreparation(entry.preparation, input.preparation, context.perRoundFields)))
    );
  };
  const previous = context?.roles.find((row) => row.role === role && row.adapter === adapter.id);
  const prior = previous && matches(previous.id) ? previous : undefined;
  const canShare = (id: string) =>
    context?.roles.some(
      (row) =>
        row.adapter === adapter.id &&
        row.id === id &&
        context.shares[role]?.shareWith?.includes(row.role)
    ) ?? false;
  const policy = await deps.reusePolicy?.(adapter.id, input.todoId, caller);
  if (policy?.mode === 'per_todo' && !prior && !context?.roles.some((row) => canShare(row.id)))
    return null;
  const free = await deps.freeWorkers?.(adapter.id, input.todoId, caller.sessionId);
  if (
    !free?.size &&
    !prior &&
    !context?.roles.some((row) => canShare(row.id)) &&
    !(policy?.mode === 'per_ask' && policy.sameMatter.length)
  )
    return null;
  const sameMatter = (id: string) => !!policy?.sameMatter.includes(id);
  const wanted = !!(input.model || input.effort);
  const configured =
    wanted && adapter.resolveStartConfiguration
      ? await adapter.resolveStartConfiguration(input)
      : null;
  if (wanted && adapter.resolveStartConfiguration && !configured) return null;
  if (configured && !configured.ok) return configured;
  const requested = configured?.ok
    ? configured.value
    : wanted
      ? { model: input.model, effort: input.effort, provider: input.provider }
      : null;
  const groups = await adapter.find({ folder, includeClosed: false, limit: 50 });
  const discovered = groups.flatMap((group) => group.work);
  if (prior && !discovered.some((work) => work.ref.id === prior.id) && adapter.status) {
    const priorStatus = await adapter
      .status({ adapter: adapter.id, id: prior.id })
      .catch(() => null);
    if (priorStatus?.ok) discovered.push(priorStatus.value);
    else if (isBusyRefusal(priorStatus))
      discovered.push({
        ref: { adapter: adapter.id, id: prior.id },
        title: prior.id,
        place: { ...input.place, folder },
        status: 'running',
        lastActivityAt: 0,
      });
  }
  const candidates = discovered.map((work) => ({
    work,
    free:
      matches(work.ref.id) &&
      (prior
        ? work.ref.id === prior.id
        : (!!free?.has(work.ref.id) || canShare(work.ref.id)) &&
          (canShare(work.ref.id) || !policy || sameMatter(work.ref.id)) &&
          !context?.roles.some(
            (row) =>
              row.adapter === work.ref.adapter &&
              row.id === work.ref.id &&
              row.role !== role &&
              !context.shares[role]?.shareWith?.includes(row.role)
          )),
    sameMatterAt: free && 'get' in free ? (free.get(work.ref.id)?.sameMatterAt ?? null) : null,
    settledAt: free && 'get' in free ? (free.get(work.ref.id)?.settledAt ?? null) : null,
  }));
  const sameMatterCandidates = candidates.filter(
    ({ work }) =>
      matches(work.ref.id) &&
      !context?.roles.some(
        (row) =>
          row.adapter === work.ref.adapter &&
          row.id === work.ref.id &&
          row.role !== role &&
          !context.shares[role]?.shareWith?.includes(row.role)
      )
  );
  const existing = prior && candidates.find(({ work }) => work.ref.id === prior.id);
  let busyRole: WorkerReuseCandidate | null = null;
  if (existing && todoId) {
    const key = `${existing.work.ref.adapter}\u0000${existing.work.ref.id}`;
    const live = await adapter.status?.(existing.work.ref).catch(() => null);
    if (
      reuseHolds.has(key) ||
      isBusyRefusal(live) ||
      (live?.ok ? isBusyWork(live.value.status) : isBusyWork(existing.work.status))
    ) {
      busyRole = existing;
    }
  }
  const request = {
    adapter: adapter.id,
    folder,
    refreshStatus: !!adapter.status,
    roleWorker: prior?.id ?? context?.roles.find((row) => canShare(row.id))?.id,
    excludeRefs: input.excludeRefs,
  };
  let busy: WorkerReuseCandidate | undefined;
  for (;;) {
    const decision = reuseWorkerDecision(
      candidates,
      sameMatterCandidates,
      request,
      policy?.mode === 'per_ask' && input.todoId && deps.todoWorker ? policy.sameMatter : [],
      busyRole
    );
    if (decision.action === 'start') break;
    if (decision.action === 'wait') {
      if (decision.role && todoId) {
        const queued =
          (await deps.todoWorker?.wait(todoId, decision.candidate.work.ref, input.message)) ??
          'none';
        return reject('worker_busy', WORKER_BUSY_DETAIL[queued], true);
      }
      if (todoId && (!decision.candidate.free || !adapter.compact)) {
        await deps.recordWorkerReuse?.(todoId, {
          worker: decision.candidate.work.ref,
          result: 'fresh',
          reason: !decision.candidate.free ? 'other_todo' : 'cannot_compact',
        });
        break;
      }
      busy = decision.candidate;
      break;
    }
    const chosen = decision.candidate;
    candidates.splice(candidates.indexOf(chosen), 1);
    const work = chosen.work;
    const key = `${work.ref.adapter}\u0000${work.ref.id}`;
    if (reuseHolds.has(key)) {
      if (prior?.id === work.ref.id && todoId) {
        const queued = (await deps.todoWorker?.wait(todoId, work.ref, input.message)) ?? 'none';
        return reject('worker_busy', WORKER_BUSY_DETAIL[queued], true);
      }
      continue;
    }
    reuseHolds.add(key);
    let releaseOnExit = true;
    const releaseHold = () => {
      if (!releaseOnExit) return;
      releaseOnExit = false;
      reuseHolds.delete(key);
    };
    const deferRelease = () => {
      setTimeout(() => reuseHolds.delete(key), REUSE_HOLD_MS).unref?.();
      releaseOnExit = false;
    };
    try {
      const status = await adapter.status?.(work.ref).catch(() => null);
      const identity = status?.ok ? status.value : null;
      if (adapter.status && identity?.status !== 'done') {
        releaseHold();
        if (prior?.id === work.ref.id && (identity || isBusyRefusal(status)) && todoId) {
          const queued = (await deps.todoWorker?.wait(todoId, work.ref, input.message)) ?? 'none';
          return reject('worker_busy', WORKER_BUSY_DETAIL[queued], true);
        }
        continue;
      }
      const seen = await recordedIdentity(adapter, work.ref, identity, deps);
      if (requested && !identityMatches(requested, seen, adapter.id)) continue;
      const selected =
        input.provenance || requested
          ? { ...work, model: identity?.model, effort: identity?.effort }
          : work;
      const claimed = deps.claimWorker
        ? await deps.claimWorker(
            work.ref,
            todoId,
            role,
            seen.identity?.model,
            seen.identity?.effort,
            context?.shares[role]?.shareWith
          )
        : true;
      if (!claimed) {
        releaseHold();
        if (prior?.id === work.ref.id && todoId) {
          const queued = (await deps.todoWorker?.wait(todoId, work.ref, input.message)) ?? 'none';
          return reject('worker_busy', WORKER_BUSY_DETAIL[queued], true);
        }
        continue;
      }
      let clean = planCleanWorker({
        sameTodo: !todoId || prior?.id === work.ref.id || canShare(work.ref.id),
        named: false,
        started: true,
        sameMatter: sameMatter(work.ref.id),
        released: false,
        otherTodo: false,
        canCompact: !!adapter.compact,
      });
      const scope =
        inputId &&
        todoId &&
        caller.source === 'internal' &&
        role === 'do' &&
        adapter.id === 'codex-desktop' &&
        clean.action !== 'fresh' &&
        identity?.execution &&
        identity.execution.machine === deps.daemonName &&
        deps.workInputs?.retarget &&
        deps.reserveCheckout
          ? { inputId, folder: identity.execution.directory }
          : null;
      if (scope) await deps.reserveCheckout?.(scope.inputId, scope.folder);
      if (clean.action === 'compact') {
        const confirmed = await compactBeforeReuse(
          { ref: work.ref, sameMatter: true, compact: adapter.compact },
          caller,
          deps.warn ?? (() => {})
        );
        if (!confirmed) clean = { action: 'fresh', reason: 'not_confirmed' };
        else if (relayedTodoId) {
          deferRelease();
          return { ok: true, value: selected, pendingReuse: confirmed };
        } else if (todoId)
          await deps.recordWorkerReuse?.(todoId, {
            worker: work.ref,
            result: 'compacted',
            ...confirmed,
          });
      }
      if (clean.action === 'fresh') {
        if (scope) await deps.workInputs?.retarget?.(scope.inputId, null);
        if (todoId) {
          await deps.unclaimWorker?.(todoId, work.ref, input.role);
          await deps.recordWorkerReuse?.(todoId, {
            worker: work.ref,
            result: 'fresh',
            reason: clean.reason,
          });
        }
        const index = sameMatterCandidates.indexOf(chosen);
        if (index >= 0) sameMatterCandidates.splice(index, 1);
        continue;
      }
      const closed = closedTodoRefusal(todoId, caller, deps);
      if (closed && todoId) {
        releaseHold();
        await deps.unclaimWorker?.(todoId, work.ref, input.role);
        return closed;
      }
      const message = reuseMessage(input, from, work.ref, identity);
      if (inputId) await deps.workInputs?.retarget?.(inputId, work.ref);
      const sent = await adapter.send!(work.ref, message, { from, caller });
      if (sent.ok) {
        deferRelease();
        return reusedWork(selected, sent.value);
      }
      releaseHold();
      const passed = canReplaceWorker(sent);
      if (passed && inputId) await deps.workInputs?.retarget?.(inputId, null);
      if (sent.notSent && todoId) await deps.unclaimWorker?.(todoId, work.ref, input.role);
      await deps.markUnusable?.(work.ref, sent.reason);
      if (passed) continue;
      const reported = await reportUncertainWorkSend(sent, { ref: work.ref, message }, from, deps);
      return reported.ok ? sent : reported;
    } finally {
      releaseHold();
    }
  }
  if (busy && input.todoId && deps.todoWorker) {
    const status = await adapter.status?.(busy.work.ref).catch(() => null);
    if (
      status?.ok &&
      (isBusyWork(status.value.status) || (!busy.free && status.value.status === 'done')) &&
      (!requested ||
        identityMatches(
          requested,
          await recordedIdentity(adapter, busy.work.ref, status.value, deps),
          adapter.id
        ))
    ) {
      const queued = await deps.todoWorker.wait(input.todoId, busy.work.ref, input.message);
      if (queued === 'none') return null;
      return reject('worker_busy', WORKER_BUSY_DETAIL[queued], true);
    }
  }
  return null;
}

export function routeSend(input: SendInput, deps: WorkVerbDeps) {
  return pickAvailableRoute(
    input.mode && input.mode !== 'auto' ? input.mode : 'send',
    input.ref,
    deps
  );
}

export async function sendWork(
  route: Route<'send'>,
  input: SendInput,
  from: string,
  caller: OperationCaller,
  deps: WorkVerbDeps
): Promise<SendResult> {
  const idempotency = input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {};
  if ('local' in route)
    return route.local(input.ref, input.message, { from, caller, ...idempotency });
  const result = await forwardWork(
    route.daemon,
    'work.send',
    {
      ref: localRef(input.ref),
      message: input.message,
      ...(input.mode ? { mode: input.mode } : {}),
      ...idempotency,
      from: qualifyWorkOrigin(from, deps),
    },
    SendWorkResultSchema,
    deps.remote,
    REMOTE_SEND_TIMEOUT_MS
  );
  if (result.ok) return result;
  return annotateUnreachable(
    result,
    'The message may still have been delivered; check work.status before sending it again.'
  );
}

async function reportUncertainWorkSend(
  result: SendResult,
  input: SendInput,
  from: string,
  deps: WorkVerbDeps
): Promise<SendResult> {
  if (
    input.ref.adapter !== 'codex-desktop' ||
    input.ref.daemon ||
    result.ok ||
    result.reason !== 'not_delivered' ||
    !result.uncertainDesktopInputId ||
    result.notSent ||
    !deps.reportUncertain
  )
    return result;
  const status = await deps
    .adapters()
    .find((adapter) => adapter.id === input.ref.adapter)
    ?.status?.(input.ref)
    .catch(() => null);
  const lastCompletion = status?.ok ? status.value.turnEnds?.at(-1)?.at : undefined;
  try {
    await deps.reportUncertain({
      id: result.uncertainDesktopInputId,
      ref: input.ref,
      from,
      detail: result.detail,
      lastCompletion,
    });
    return result;
  } catch (error) {
    return {
      ...result,
      detail: `${result.detail} Uncertainty report could not be persisted: ${String(error)}`,
    };
  }
}

export function routeStatus(input: RefInput, deps: WorkVerbDeps) {
  return pickAvailableRoute('status', input.ref, deps);
}

export async function readWorkStatus(
  route: Route<'status'>,
  input: StatusInput,
  deps: WorkVerbDeps
): Promise<StatusResult> {
  if ('local' in route)
    return input.receipt
      ? route.local(input.ref, input.since, input.receipt)
      : route.local(input.ref, input.since);
  const result = await forwardWork(
    route.daemon,
    'work.status',
    {
      ref: localRef(input.ref),
      ...(input.since !== undefined ? { since: input.since } : {}),
      ...(input.receipt ? { receipt: input.receipt } : {}),
    },
    WorkStatusResultSchema,
    deps.remote,
    remoteDesktopWorkTimeout(input.ref.adapter)
  );
  return result.ok ? { ok: true, value: stampWork(result.value, route.daemon) } : result;
}

async function remoteControlWork(
  route: Route<'remoteControl'>,
  input: RefInput,
  caller: OperationCaller,
  deps: WorkVerbDeps
): Promise<z.infer<typeof RemoteControlWorkResultSchema>> {
  if ('local' in route)
    return route.local(input.ref, {
      from: selectMessageOrigin(caller),
      caller,
    });
  return forwardWork(
    route.daemon,
    'work.remoteControl',
    { ref: localRef(input.ref) },
    RemoteControlWorkResultSchema,
    deps.remote,
    REMOTE_SEND_TIMEOUT_MS
  );
}

export function routeStop(input: RefInput, deps: WorkVerbDeps) {
  return pickAvailableRoute('stop', input.ref, deps);
}

export async function stopWork(
  route: Route<'stop'>,
  input: RefInput,
  caller: OperationCaller,
  deps: WorkVerbDeps
): Promise<StopResult> {
  if ('local' in route)
    return route.local(input.ref, { from: selectMessageOrigin(caller), caller });
  return forwardWork(
    route.daemon,
    'work.stop',
    { ref: localRef(input.ref) },
    StopWorkResultSchema,
    deps.remote,
    remoteDesktopWorkTimeout(input.ref.adapter)
  );
}

function presentWorkIdentity<T extends WorkSummary>(result: Result<T>): Result<T> {
  return result.ok
    ? {
        ...result,
        value: { ...result.value, worker: workerIdentity(result.value.ref, result.value.title) },
      }
    : result;
}

function resolveStartPlace(
  input: StartDraft,
  caller: OperationCaller,
  deps: WorkVerbDeps
): Gate<StartInput> | Promise<Gate<StartInput>> {
  return (
    deps.startPlace?.(input, caller) ??
    (input.place
      ? { value: { ...input, place: input.place } }
      : {
          reason: reject(
            'invalid_place',
            'Choose a place or a non-coding todo for the shared home.'
          ),
        })
  );
}

const runStartWork = (superpipe({})('work.start') as PipelineAPI)
  .input(['input', 'caller', 'deps'])
  .pipe(neoTodoRecords, ['input', 'caller', 'deps'], 'records')
  .pipe(workSourceFacts, ['input', 'caller', 'deps'], 'sourceFacts')
  .pipe(requireWorkSource, ['sourceFacts', 'input'], 'result:outcome')
  .pipe(resolveStartPlace, ['input', 'caller', 'deps'], 'result:outcome')
  .pipe(
    (input: StartInput, caller: OperationCaller, deps: WorkVerbDeps) =>
      input.role === 'check'
        ? (deps.preparePlanCheck?.(input, caller) ??
          (caller.planCheckAttempt
            ? { reason: reject('unsupported', 'Plan checks are unavailable.', true) }
            : { value: input }))
        : { value: input },
    ['outcome', 'caller', 'deps'],
    'result:outcome'
  )
  .pipe(usesDesktopWorkerSettings, ['outcome', 'caller'], 'desktop')
  .pipe(
    (resolved: StartInput, desktop: boolean) =>
      desktop ? withoutDesktopWorkerEffort(resolved) : resolved,
    ['outcome', 'desktop'],
    'input'
  )
  .pipe(routeStart, ['input', 'deps'], 'result:outcome')
  .pipe(admitRemoteCaller, ['outcome', 'caller'], 'result:outcome')
  .pipe(readRemoteAdapter, ['outcome', 'input', 'deps'], 'result:outcome')
  .pipe(admitRemoteCopilotStart, ['outcome', 'input'], 'result:outcome')
  .pipe(admitRemoteStartIdentity, ['outcome', 'input'], 'result:outcome')
  .pipe(requireStartIdentity, ['outcome', 'input', 'desktop'], 'result:outcome')
  .pipe(
    (route: Route<'start'>, input: StartInput): Gate<Route<'start'>> => {
      const admitted = workStartPreparation.admit(
        input.preparation,
        route.supportsStartPreparation === true
      );
      return 'reason' in admitted ? admitted : { value: route };
    },
    ['outcome', 'input'],
    'result:outcome'
  )
  .pipe(admitPermissionMode, ['outcome', 'input'], 'result:outcome')
  .pipe(admitStartWorkspace, ['outcome', 'input', 'desktop'], 'result:outcome')
  .pipe(selectSendOrigin, ['input', 'caller'], 'from')
  .pipe(acceptWorkInput, ['input', 'from', 'caller', 'deps', 'records'], 'inputId')
  .pipe(workReplyInput, ['input', 'from', 'caller', 'deps'], 'deliveryInput')
  .pipe(
    (
      route: Route<'start'>,
      input: StartInput,
      from: string,
      caller: OperationCaller,
      deps: WorkVerbDeps,
      inputId: string | undefined,
      desktop: boolean
    ) =>
      recordThrownWork(
        async () =>
          (input.planStepIds || desktop || input.exclusiveWorkspace
            ? null
            : await reuseIdleWorker(route, input, from, caller, deps, inputId)) ??
          startWork(route, input, from, caller, deps, inputId),
        inputId,
        deps
      ),
    ['outcome', 'deliveryInput', 'from', 'caller', 'deps', 'inputId', 'desktop'],
    'outcome'
  )
  .pipe(recordWorkOutcome, ['inputId', 'input', 'outcome', 'deps'], 'outcome')
  .pipe(manualTodoStart, ['outcome', 'input', 'caller', 'deps'], 'boundTodo')
  .pipe(
    async (boundTodo: string | undefined, outcome: StartResult, deps: WorkVerbDeps) => {
      if (boundTodo && outcome.ok) await deps.bindStartedTodo?.(boundTodo, outcome.value.ref);
      return outcome;
    },
    ['boundTodo', 'outcome', 'deps'],
    'outcome'
  )
  .pipe(
    (outcome: StartResult, deps: WorkVerbDeps) =>
      syncLocalSessions(outcome, outcome.ok ? outcome.value.ref : undefined, deps),
    ['outcome', 'deps'],
    'outcome'
  )
  .pipe(presentWorkIdentity, 'outcome', 'outcome')
  .pipe(withTodoRecords, ['outcome', 'records'], 'outcome')
  .endAsync('outcome') as (
  input: StartDraft,
  caller: OperationCaller,
  deps: WorkVerbDeps
) => Promise<StartResult>;

function isOrdinaryInput(
  input: QueuedInput,
  caller: OperationCaller,
  enabled: boolean
): input is SendInput {
  return (
    'message' in input &&
    caller.role === 'neo' &&
    !workAdapterTraits(input.ref.adapter).directInput &&
    input.mode !== 'steer' &&
    enabled
  );
}

async function queueOrdinaryInput<Value>(
  input: QueuedInput,
  caller: OperationCaller,
  route: Value,
  deps: WorkVerbDeps
): Promise<{ value: Value } | { reason: SendResult }> {
  if (!isOrdinaryInput(input, caller, !!deps.queueInput)) return { value: route };
  const inputId = await deps.queueInput!(input, selectSendOrigin(input, caller), caller);
  return { reason: { ok: true, value: { delivered: false, inputId } } };
}

const workSourceStages = (pipeline: PipelineAPI) =>
  pipeline
    .pipe(admitRemoteCaller, ['outcome', 'caller'], 'result:outcome')
    .pipe(requireSendPurpose, ['input', 'caller', 'outcome', 'deps'], 'result:outcome')
    .pipe(workSourceFacts, ['input', 'caller', 'deps'], 'sourceFacts')
    .pipe(requireWorkSource, ['sourceFacts', 'outcome'], 'result:outcome');

const workChangeStages = <Verb, Input, Outcome extends QueuedResult>(
  pipeline: PipelineAPI,
  change: (
    route: Verb,
    input: Input,
    from: string,
    caller: OperationCaller,
    deps: WorkVerbDeps
  ) => Promise<Outcome>
) =>
  pipeline
    .pipe(requireFreeWorker, ['input', 'caller', 'outcome', 'deps'], 'result:outcome')
    .pipe(selectSendOrigin, ['input', 'caller'], 'from')
    .pipe(acceptWorkInput, ['input', 'from', 'caller', 'deps'], 'inputId')
    .pipe(workReplyInput, ['input', 'from', 'caller', 'deps'], 'deliveryInput')
    .pipe(
      (
        route: Verb,
        input: Input,
        from: string,
        caller: OperationCaller,
        deps: WorkVerbDeps,
        inputId: string | undefined
      ) => recordThrownWork(() => change(route, input, from, caller, deps), inputId, deps),
      ['outcome', 'deliveryInput', 'from', 'caller', 'deps', 'inputId'],
      'outcome'
    )
    .pipe(recordWorkOutcome, ['inputId', 'input', 'outcome', 'deps'], 'outcome');

function queueAsNextTurn<Value>(
  input: QueuedInput,
  caller: OperationCaller,
  route: Value,
  deps: WorkVerbDeps
) {
  const next = 'message' in input ? { ...input, mode: 'queue' as const } : input;
  return queueOrdinaryInput(next, caller, route, deps);
}

const runSendWork = workChangeStages(
  workSourceStages(
    (superpipe({})('work.send') as PipelineAPI)
      .input(['input', 'caller', 'deps'])
      .pipe(routeSend, ['input', 'deps'], 'result:outcome')
  )
    .pipe(requireSendIdentity, ['input', 'caller', 'outcome', 'deps'], 'result:outcome')
    .pipe(queueOrdinaryInput, ['input', 'caller', 'outcome', 'deps'], 'result:outcome'),
  sendWork
)
  .pipe(
    (outcome: SendResult, input: SendInput, deps: WorkVerbDeps) =>
      syncLocalSessions(outcome, input.ref, deps),
    ['outcome', 'input', 'deps'],
    'outcome'
  )
  .pipe(reportUncertainWorkSend, ['outcome', 'input', 'from', 'deps'], 'outcome')
  .endAsync('outcome') as (
  input: SendInput,
  caller: OperationCaller,
  deps: WorkVerbDeps
) => Promise<SendResult>;

const runWorkStatus = (superpipe({})('work.status') as PipelineAPI)
  .input(['input', 'deps'])
  .pipe(routeStatus, ['input', 'deps'], 'result:outcome')
  .pipe(readWorkStatus, ['outcome', 'input', 'deps'], 'outcome')
  .pipe(presentWorkIdentity, 'outcome', 'outcome')
  .endAsync('outcome') as (input: StatusInput, deps: WorkVerbDeps) => Promise<StatusResult>;

export const runWorkFolderStatus = (superpipe({})('work.folder.status') as PipelineAPI)
  .input(['ref', 'deps', 'recovery'])
  .pipe(
    async (
      ref: WorkRef,
      deps: WorkVerbDeps,
      recovery?: { checkout: string; job?: string; untracked?: boolean }
    ): Promise<Result<WorkerFolder>> => {
      if (ref.daemon)
        return forwardWork(
          ref.daemon,
          'work.folder.status',
          { ref: localRef(ref) },
          WorkFolderResultSchema,
          deps.remote
        );
      try {
        const checkout = (await deps.workerCheckout?.(ref)) ?? null;
        return {
          ok: true,
          value: await readWorkerFolder(
            checkout,
            !!checkout && checkout === recovery?.checkout,
            recovery?.job,
            checkout === recovery?.checkout && recovery?.untracked === true
          ),
        };
      } catch (error) {
        return reject('unreachable', error instanceof Error ? error.message : String(error));
      }
    },
    ['ref', 'deps', 'recovery'],
    'outcome'
  )
  .endAsync('outcome') as (
  ref: WorkRef,
  deps: WorkVerbDeps,
  recovery?: { checkout: string; job?: string; untracked?: boolean }
) => Promise<Result<WorkerFolder>>;

type TurnsInput = z.infer<typeof WorkTurnsInputSchema>;
type TurnsResult = z.infer<typeof WorkTurnsResultSchema>;

const runWorkTurns = (superpipe({})('work.turns') as PipelineAPI)
  .input(['input', 'deps'])
  .pipe(
    (input: TurnsInput, deps: WorkVerbDeps) => pickAvailableRoute('turns', input.ref, deps),
    ['input', 'deps'],
    'result:outcome'
  )
  .pipe(
    async (route: Route<'turns'>, input: TurnsInput, deps: WorkVerbDeps): Promise<TurnsResult> =>
      'local' in route
        ? route.local(input.ref, input.cursor, input.limit)
        : forwardWork(
            route.daemon,
            'work.turns',
            { ...input, ref: localRef(input.ref) },
            WorkTurnsResultSchema,
            deps.remote,
            remoteDesktopWorkTimeout(input.ref.adapter)
          ),
    ['outcome', 'input', 'deps'],
    'outcome'
  )
  .endAsync('outcome') as (input: TurnsInput, deps: WorkVerbDeps) => Promise<TurnsResult>;

type QueuedInput = SendInput | z.infer<typeof WithdrawWorkInputSchema>;
type QueuedResult = SendResult | z.infer<typeof WithdrawWorkResultSchema>;
function routeQueuedInput(input: QueuedInput, deps: WorkVerbDeps) {
  return pickAvailableRoute('message' in input ? 'queue' : 'withdraw', input.ref, deps);
}
async function changeQueuedInput(
  route: Route<'queue' | 'withdraw'>,
  input: QueuedInput,
  from: string,
  caller: OperationCaller,
  deps: WorkVerbDeps
): Promise<QueuedResult> {
  if ('local' in route)
    return route.local(input.ref, 'message' in input ? input.message : input.queuedSubmissionId, {
      from,
      caller,
      ...('idempotencyKey' in input && input.idempotencyKey
        ? { idempotencyKey: input.idempotencyKey }
        : {}),
    });
  const forwarded = {
    ...input,
    ref: localRef(input.ref),
    from: qualifyWorkOrigin(from, deps),
  };
  const result =
    'message' in input
      ? await forwardWork(
          route.daemon,
          'work.queue',
          forwarded,
          SendWorkResultSchema,
          deps.remote,
          REMOTE_SEND_TIMEOUT_MS
        )
      : await forwardWork(
          route.daemon,
          'work.withdraw',
          forwarded,
          WithdrawWorkResultSchema,
          deps.remote,
          REMOTE_SEND_TIMEOUT_MS
        );
  return result.ok
    ? result
    : annotateUnreachable(
        result,
        'The input may already have been queued or withdrawn; inspect its owning daemon before retrying.'
      );
}
const runQueueWork = workChangeStages(
  workSourceStages(
    (superpipe({})('work.queue') as PipelineAPI)
      .input(['input', 'caller', 'deps'])
      .pipe(routeQueuedInput, ['input', 'deps'], 'result:outcome')
  )
    .pipe(requireSendIdentity, ['input', 'caller', 'outcome', 'deps'], 'result:outcome')
    .pipe(queueAsNextTurn, ['input', 'caller', 'outcome', 'deps'], 'result:outcome'),
  changeQueuedInput
).endAsync('outcome') as (
  input: QueuedInput,
  caller: OperationCaller,
  deps: WorkVerbDeps
) => Promise<QueuedResult>;

const runWithdrawWork = workChangeStages(
  workSourceStages(
    (superpipe({})('work.withdraw') as PipelineAPI)
      .input(['input', 'caller', 'deps'])
      .pipe(routeQueuedInput, ['input', 'deps'], 'result:outcome')
  ).pipe(queueAsNextTurn, ['input', 'caller', 'outcome', 'deps'], 'result:outcome'),
  changeQueuedInput
).endAsync('outcome') as (
  input: QueuedInput,
  caller: OperationCaller,
  deps: WorkVerbDeps
) => Promise<QueuedResult>;

const runRenameWork = (superpipe({})('work.rename') as PipelineAPI)
  .input(['input', 'caller', 'deps'])
  .pipe(
    (input: RenameInput, deps: WorkVerbDeps) => pickAvailableRoute('rename', input.ref, deps),
    ['input', 'deps'],
    'result:outcome'
  )
  .pipe(admitRemoteCaller, ['outcome', 'caller'], 'result:outcome')
  .pipe(
    async (
      route: Route<'rename'>,
      input: RenameInput,
      caller: OperationCaller,
      deps: WorkVerbDeps
    ) =>
      'local' in route
        ? route.local(input.ref, input.title, { from: selectMessageOrigin(caller), caller })
        : forwardWork(
            route.daemon,
            'work.rename',
            { ...input, ref: localRef(input.ref) },
            RenameWorkResultSchema,
            deps.remote,
            remoteDesktopWorkTimeout(input.ref.adapter)
          ),
    ['outcome', 'input', 'caller', 'deps'],
    'outcome'
  )
  .endAsync('outcome') as (
  input: RenameInput,
  caller: OperationCaller,
  deps: WorkVerbDeps
) => Promise<z.infer<typeof RenameWorkResultSchema>>;

const runStopWork = (superpipe({})('work.stop') as PipelineAPI)
  .input(['input', 'caller', 'deps'])
  .pipe(routeStop, ['input', 'deps'], 'result:outcome')
  .pipe(admitRemoteCaller, ['outcome', 'caller'], 'result:outcome')
  .pipe(stopWork, ['outcome', 'input', 'caller', 'deps'], 'outcome')
  .pipe(
    (outcome: StopResult, input: RefInput, deps: WorkVerbDeps) =>
      syncLocalSessions(outcome, input.ref, deps),
    ['outcome', 'input', 'deps'],
    'outcome'
  )
  .endAsync('outcome') as (
  input: RefInput,
  caller: OperationCaller,
  deps: WorkVerbDeps
) => Promise<StopResult>;

const runRemoteControlWork = (superpipe({})('work.remoteControl') as PipelineAPI)
  .input(['input', 'caller', 'deps'])
  .pipe(
    (input: RefInput, deps: WorkVerbDeps) => pickAvailableRoute('remoteControl', input.ref, deps),
    ['input', 'deps'],
    'result:outcome'
  )
  .pipe(admitRemoteCaller, ['outcome', 'caller'], 'result:outcome')
  .pipe(remoteControlWork, ['outcome', 'input', 'caller', 'deps'], 'outcome')
  .endAsync('outcome') as (
  input: RefInput,
  caller: OperationCaller,
  deps: WorkVerbDeps
) => Promise<z.infer<typeof RemoteControlWorkResultSchema>>;

const WorkAdaptersInputSchema = z.object({
  daemon: z.string().min(1).optional(),
  usage: z.boolean().optional(),
  startFor: z.string().min(1).optional(),
});

async function listWorkAdapters(
  { daemon, usage: withUsage, startFor }: z.infer<typeof WorkAdaptersInputSchema>,
  deps: WorkVerbDeps
): Promise<z.infer<typeof WorkAdaptersResultSchema>> {
  if (daemon && daemon !== deps.daemonName)
    return forwardWork(
      daemon,
      'work.adapters',
      { ...(withUsage ? { usage: true } : {}), ...(startFor ? { startFor } : {}) },
      WorkAdaptersResultSchema,
      deps.remote,
      withUsage ? REMOTE_USAGE_TIMEOUT_MS : undefined
    );
  await Promise.all([deps.refreshAdapters?.(), deps.refreshAvailability?.()]);
  const adapters = deps.adapters();
  const requested = adapters.find((entry) => entry.id === startFor);
  const models = async () => {
    if (!requested?.capabilities.includes('start') || !requested.identity) return;
    const provider = requested.identity.fixedProvider;
    if (requested.startModels && provider)
      return (await requested.startModels())?.map(({ id, efforts, isDefault }) => ({
        provider,
        id,
        efforts: [...efforts],
        isDefault,
      }));
    return (await deps.availableModels?.())
      ?.filter((m) => m.available !== false && (!provider || m.provider === provider))
      .map((m) => ({
        provider: m.provider,
        id: m.id,
        tier: m.tier,
        isDefault: [m.id, m.alias].includes(
          deps.provider?.(m.provider)?.getModelForTier?.('default') ?? ''
        ),
        efforts: m.effortLevels ?? m.codexReasoning?.levels ?? [],
      }));
  };
  const catalog = models().catch(() => undefined);
  const providersFor = async () => {
    if (!withUsage || startFor !== 'hyperneo') return;
    const ids = new Set((await catalog)?.map((row) => row.provider));
    return Promise.all(
      [...ids].map(async (provider) => {
        const owner = deps.provider?.(provider);
        const { availability } = await readAccess(owner).catch(() => ({
          availability: 'availability unknown' as const,
        }));
        const usage =
          availability === 'ready' ? await owner?.getUsage?.().catch(() => undefined) : undefined;
        return {
          provider,
          availability,
          ...(usage?.supported ? { windows: usage.windows } : {}),
          ...(usage?.supported && usage.balances ? { balances: usage.balances } : {}),
        };
      })
    );
  };
  const [health, usage, startModels, providers] = await Promise.all([
    deps.health?.(),
    withUsage ? deps.usage?.() : undefined,
    catalog,
    providersFor(),
  ]);
  const ids = new Set([...adapters.map((adapter) => adapter.id), ...Object.keys(health ?? {})]);
  return {
    ok: true,
    value: [...ids].map((id) => {
      const adapter = adapters.find((entry) => entry.id === id);
      const capabilities =
        adapter?.capabilities.flatMap((capability) => {
          const routed = RoutedCapabilitySchema.safeParse(capability);
          return routed.success && (routed.data === 'find' || adapter[routed.data])
            ? [routed.data]
            : [];
        }) ?? [];
      return {
        id,
        capabilities,
        ...(id === COPILOT_ADAPTER_ID
          ? { displayName: 'Copilot', copilotClients: [...(adapter?.copilotClients ?? [])] }
          : {}),
        ...(adapter?.steerBehavior && capabilities.includes('steer')
          ? { steerBehavior: adapter.steerBehavior }
          : {}),
        ...(adapter?.identity ? { identity: adapter.identity } : {}),
        ...(adapter?.supportsStartPreparation && { supportsStartPreparation: true }),
        ...(health?.[id] ? { health: health[id] } : {}),
        ...(usage?.[id] ? { usage: usage[id] } : {}),
        ...(id === startFor && startModels ? { startModels } : {}),
        ...(id === 'hyperneo' && providers ? { providers } : {}),
        ...(adapter?.unsupportedCapabilities
          ? { unsupportedCapabilities: adapter.unsupportedCapabilities }
          : {}),
      };
    }),
  };
}

const runWorkAdapters = (superpipe({})('work.adapters') as PipelineAPI)
  .input(['input', 'deps'])
  .pipe(listWorkAdapters, ['input', 'deps'], 'outcome')
  .endAsync('outcome') as typeof listWorkAdapters;

export function createWorkVerbOperations(deps: WorkVerbDeps): OperationDefinition[] {
  return [
    defineOperation({
      name: 'work.rename',
      description: neoToolDescription('work.rename'),
      inputSchema: RenameWorkInputSchema,
      resultSchema: RenameWorkResultSchema,
      policy: { safetyClass: 'mutate' },
      execute: (input, caller) => runRenameWork(input, caller, deps),
    }),
    defineOperation({
      name: 'work.adapters',
      description: neoToolDescription('work.adapters'),
      inputSchema: WorkAdaptersInputSchema,
      resultSchema: WorkAdaptersResultSchema,
      policy: { safetyClass: 'read' },
      execute: (input) => runWorkAdapters(input, deps),
    }),
    defineOperation({
      name: 'work.start',
      description: neoToolDescription('work.start'),
      inputSchema: StartWorkInputSchema,
      resultSchema: StartWorkResultSchema,
      policy: { safetyClass: 'mutate' },
      execute: (input, caller) => withWorkerStart(() => runStartWork(input, caller, deps)),
    }),
    defineOperation({
      name: 'work.send',
      description: neoToolDescription('work.send'),
      inputSchema: SendWorkInputSchema,
      resultSchema: SendWorkResultSchema,
      policy: { safetyClass: 'mutate' },
      execute: (input, caller) => runSendWork(input, caller, deps),
    }),
    defineOperation({
      name: 'work.queue',
      description: neoToolDescription('work.queue'),
      inputSchema: SendWorkInputSchema,
      resultSchema: SendWorkResultSchema,
      policy: { safetyClass: 'mutate' },
      execute: (input, caller) => runQueueWork(input, caller, deps) as Promise<SendResult>,
    }),
    defineOperation({
      name: 'work.withdraw',
      description: neoToolDescription('work.withdraw'),
      inputSchema: WithdrawWorkInputSchema,
      resultSchema: WithdrawWorkResultSchema,
      policy: { safetyClass: 'mutate' },
      execute: (input, caller) =>
        runWithdrawWork(input, caller, deps) as Promise<z.infer<typeof WithdrawWorkResultSchema>>,
    }),
    defineOperation({
      name: 'work.status',
      description: neoToolDescription('work.status'),
      inputSchema: WorkStatusInputSchema,
      resultSchema: WorkStatusResultSchema,
      policy: { safetyClass: 'read' },
      execute: (input) => runWorkStatus(input, deps),
    }),
    defineOperation({
      name: 'work.folder.status',
      description: neoToolDescription('work.folder.status'),
      inputSchema: WorkRefInputSchema,
      resultSchema: WorkFolderResultSchema,
      policy: { safetyClass: 'read' },
      execute: ({ ref }) => runWorkFolderStatus(ref, deps),
    }),
    defineOperation({
      name: 'work.turns',
      description: neoToolDescription('work.turns'),
      inputSchema: WorkTurnsInputSchema,
      resultSchema: WorkTurnsResultSchema,
      policy: { safetyClass: 'read' },
      execute: (input) => runWorkTurns(input, deps),
    }),
    defineOperation({
      name: 'work.stop',
      description: neoToolDescription('work.stop'),
      inputSchema: WorkRefInputSchema,
      resultSchema: StopWorkResultSchema,
      policy: { safetyClass: 'mutate' },
      execute: (input, caller) => runStopWork(input, caller, deps),
    }),
    defineOperation({
      name: 'work.remoteControl',
      description: neoToolDescription('work.remoteControl'),
      inputSchema: WorkRefInputSchema,
      resultSchema: RemoteControlWorkResultSchema,
      policy: { safetyClass: 'mutate' },
      execute: (input, caller) => runRemoteControlWork(input, caller, deps),
    }),
  ];
}
