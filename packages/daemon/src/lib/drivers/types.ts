import type { WorktreeProtection } from './work-placement.ts';
import { WorkerIdentitySchema } from './worker-identity-schema.ts';
import type { NeoWorkerPermissionMode } from '@hyperneo/shared/types/settings';
import { z } from 'zod';
import type { WorkTurnPage } from '../../storage/work-turn-page.ts';
import type { WorkTurn } from '../../storage/work-turns.ts';
import { workStartConfiguration } from './start-configuration.ts';
import { workStartPreparation } from './start-preparation.ts';
import type { OperationCaller } from '../operations/registry.ts';
import type { UsageSourceId } from '../usage/calls.ts';
import {
  WorkRemoteControlStateSchema,
  type RemoteControlWorkValue,
} from './remote-control-state.ts';

export const WorkStatusSchema = z.enum([
  'queued',
  'running',
  'needs_you',
  'done',
  'failed',
  'stopped',
]);

export const PlaceSchema = z.object({
  machine: z.string(),
  daemon: z.string().min(1).optional(),
  folder: z.string().optional(),
  location: z
    .string()
    .optional()
    .describe('Where the place is inside its adapter, when it has no folder.'),
  name: z.string(),
  codeIdentity: z.string().optional(),
  remotes: z.array(z.string()).optional(),
  repoName: z.string().optional(),
  toolProject: z.object({ id: z.string(), name: z.string() }).optional(),
});

export const WorkRefSchema = z.object({
  adapter: z.string().min(1),
  daemon: z.string().min(1).optional(),
  id: z.string().min(1),
});

export const WorkSnippetSchema = z.object({
  match: z.enum(['exact', 'semantic']),
  at: z.number(),
  role: z.string(),
  text: z.string(),
  handle: z.object({ sessionId: z.string(), messageId: z.string() }).optional(),
});

const DesktopUIEvidenceSchema = z.object({
  state: z.literal('ui-unconfirmed'),
  detail: z.string(),
});

export const COPILOT_ADAPTER_ID = 'copilot-cli';
export const COPILOT_DESKTOP_UNAVAILABLE =
  'Copilot Desktop is unavailable on the selected machine. Open the signed-in GitHub Copilot app there under the same system user as the HyperNeo server.';
export const CopilotClientSchema = z.enum(['desktop', 'cli']);
export const CopilotStartClientSchema = z.enum(['auto', ...CopilotClientSchema.options]);

export const WorkSummarySchema = z.object({
  execution: z.object({ directory: z.string().min(1), machine: z.string().min(1) }).optional(),
  worker: WorkerIdentitySchema.optional(),
  copilotClient: CopilotClientSchema.optional(),
  ref: WorkRefSchema,
  title: z.string(),
  place: PlaceSchema,
  status: WorkStatusSchema,
  archived: z
    .boolean()
    .describe(
      'The work was archived or ended and takes no new messages; a stopped turn alone is not archived.'
    )
    .optional(),
  lastActivityAt: z.number(),
  desktopUI: DesktopUIEvidenceSchema.optional(),
  permissionMode: z.string().optional(),
  waitingFor: z.string().max(200).optional(),
  link: z.string().optional(),
  watchHint: z
    .string()
    .describe(
      'Where the human can watch work when a harness app link is not available; relay this guidance instead of inventing a link.'
    )
    .optional(),
  model: z.string().optional(),
  provider: z.string().optional(),
  effort: z.string().optional(),
  identitySource: z.enum(['confirmed', 'declared']).optional(),
  thinkingLevel: z.string().optional(),
  identityObservation: z
    .object({
      source: z.literal('assistant-transcript'),
      at: z.number().optional(),
      messageId: z.string().optional(),
    })
    .describe('Last observed assistant runtime identity; not a prediction of the next turn.')
    .optional(),
  remoteLink: z.string().optional(),
  attach: z
    .string()
    .describe('Background job the human opens with claude attach when there is no link.')
    .optional(),
  remoteControl: WorkRemoteControlStateSchema.optional(),
  remoteControlDetail: z.string().optional(),
  score: z.number().optional(),
  hits: z.number().int().nonnegative().optional(),
  lastHitAt: z.number().optional(),
  snippets: z.array(WorkSnippetSchema).optional(),
  busy: z.literal(true).optional(),
});

export const PlaceGroupSchema = z.object({
  place: PlaceSchema,
  projectId: z.string().optional(),
  workspaces: z.array(PlaceSchema).optional(),
  lastActivityAt: z.number(),
  openCount: z.number().int().nonnegative(),
  archivedCount: z.number().int().nonnegative(),
  adapters: z.array(z.string()),
  work: z.array(WorkSummarySchema),
});

export const WorkTurnFactSchema = z.object({
  id: z.string().min(1),
  startedAt: z.number(),
  endedAt: z.number(),
  ended: z.string(),
  inputs: z.array(z.string()),
  urls: z.array(z.string()),
  finalUrls: z.array(z.string()),
  complete: z.boolean(),
  cursor: z.string().min(1),
  usage: z
    .object({
      models: z.array(
        z.object({
          model: z.string(),
          rounds: z.number(),
          input: z.number(),
          cacheRead: z.number(),
          cacheWrite: z.number(),
          output: z.number(),
        })
      ),
      context: z.object({ first: z.number(), peak: z.number(), last: z.number().optional() }),
      usageComplete: z.boolean(),
    })
    .optional(),
});

export const AdapterIdentitySchema = z.object({
  fixedProvider: z.string().optional(),
  configurable: z.boolean(),
});
export type AdapterIdentity = z.infer<typeof AdapterIdentitySchema>;

export const DESKTOP_LOGIN_MISMATCH = 'desktop_login_mismatch';
export const REMOTE_CONTROL_ON = 'remote_control_on';
export const DESKTOP_STARTER_NOT_RUNNING =
  'Open the HyperNeo starter in Claude Desktop and send it one word, then tap Open again.';

export const WorkRejectionSchema = z.enum([
  ...workStartConfiguration.refusalSchema.options,
  ...workStartPreparation.refusalSchema.options,
  'unknown_adapter',
  'worker_busy',
  'unsupported',
  'not_supported',
  'not_found',
  'not_open',
  'not_delivered',
  'claude_cli_login_expired',
  'usage_limited',
  'unreachable',
  'invalid_place',
  'busy',
  'human_only',
  'live_todo',
  'not_started_by_us',
  'human_input',
  'input_unverified',
  'worker_folder_dirty',
  DESKTOP_LOGIN_MISMATCH,
  REMOTE_CONTROL_ON,
  'todo_required',
]);

export function workResultSchema<Value extends z.ZodType>(value: Value) {
  return z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), value, records: z.array(z.string()).optional() }),
    z.object({
      ok: z.literal(false),
      reason: WorkRejectionSchema,
      detail: z.string(),
      retryAt: z
        .number()
        .optional()
        .describe('When usage_limited, the instant the provider limit resets.'),
      uncertainDesktopInputId: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Client input ID of an uncertain Desktop handoff; not a delivery receipt. Reconcile before retrying.'
        ),
      clientMessageId: z
        .string()
        .min(1)
        .optional()
        .describe('Client message ID Codex writes when an uncertain input runs.'),
      notSent: z
        .literal(true)
        .optional()
        .describe(
          'Proves no input was accepted: no dispatch or an explicit precondition refusal. Otherwise reconcile before retrying.'
        ),
    }),
  ]);
}

export const WorkInputSchema = z.object({
  inputId: z.string().optional(),
  at: z.number(),
  text: z.string(),
  human: z.boolean().optional(),
});
export const WorkExchangeEntrySchema = z.object({
  at: z.number(),
  role: z.enum(['user', 'agent']),
  text: z.string(),
});

export const WorkInputReceiptSchema = z.object({
  executionId: z.string().min(1),
  inputId: z.string().min(1),
});

export const WorkDeliverySchema = z.object({
  inputId: z.string().min(1).optional(),
  desktopUI: DesktopUIEvidenceSchema.optional(),
  delivered: z.boolean(),
  unconfirmed: z.literal(true).optional(),
  receipt: WorkInputReceiptSchema.optional(),
  queuedSubmissionId: z.string().min(1).optional(),
  steeredIntoTurnId: z.string().min(1).optional(),
  startedTurnId: z.string().min(1).optional(),
  clientMessageId: z.string().min(1).optional(),
  confirmedAt: z.number().optional(),
  remoteControl: WorkRemoteControlStateSchema.optional(),
});

export type WorkDelivery = z.infer<typeof WorkDeliverySchema>;

export const WorkInputEvidenceSchema = z.discriminatedUnion('state', [
  z
    .object({
      receipt: WorkInputReceiptSchema,
      state: z.enum(['unavailable', 'pending']),
      transcriptState: z.literal('accepted').optional(),
      replyAvailability: z.literal('reply_unavailable').optional(),
    })
    .strict(),
  z
    .object({
      receipt: WorkInputReceiptSchema,
      state: z.literal('observed'),
      transcriptState: z.enum(['accepted', 'completed']).optional(),
      exchange: z.array(WorkExchangeEntrySchema).max(40),
      exchangeCut: z.boolean(),
      replyAvailability: z.enum(['complete', 'incomplete']).optional(),
      replyReport: z.string().optional(),
      replyAt: z.number().optional(),
    })
    .strict(),
]);

export const WorkStartedSchema = WorkSummarySchema.extend({
  checkout: z
    .string()
    .optional()
    .describe('The worktree or clone the daemon created for this worker.'),
  receipt: WorkInputReceiptSchema.optional(),
  startedTurnId: z.string().min(1).optional(),
  reused: z.literal(true).optional(),
  delivery: WorkDeliverySchema.optional(),
});

export const WorkTurnEndSchema = z.object({
  startedAt: z.number().optional(),
  notify: z.literal(false).optional(),
  id: z.string().min(1),
  at: z.number(),
  message: z.string(),
});

export const WorkTurnQuestionSchema = z.object({
  id: z.string(),
  at: z.number(),
  wait: z
    .number()
    .optional()
    .describe('Opt-in stamp for the latest observed wait boundary in this turn.'),
  text: z.string(),
  actions: z.array(z.string()),
  answerInApp: z.literal(true).optional(),
});
export type WorkTurnQuestion = z.infer<typeof WorkTurnQuestionSchema>;

export const WorkDetailSchema = WorkSummarySchema.extend({
  startupNotice: z.string().optional(),
  turnEnds: z.array(WorkTurnEndSchema).optional(),
  inputEvidence: WorkInputEvidenceSchema.optional(),
  startReceipt: WorkInputReceiptSchema.optional(),
  lastReply: z.string().optional(),
  lastReplyAt: z.number().optional(),
  waitingFor: z.string().max(200).optional(),
  turnQuestion: WorkTurnQuestionSchema.optional().describe(
    'The worker is waiting on this question. When answerInApp is true, the answer belongs in the native prompt.'
  ),
  recentInputs: z.array(WorkInputSchema).optional(),
  humanInputSince: z
    .boolean()
    .optional()
    .describe(
      'Whether the transcript shows human input at or after since. Omitted when that interval could not be checked.'
    ),
  turnCutAt: z
    .number()
    .nullable()
    .optional()
    .describe(
      'When the last turn was cut off by a restart of the daemon or app that ran it. Null while that cannot be told from a running turn.'
    ),
  exchange: z.array(WorkExchangeEntrySchema).optional(),
  exchangeCut: z.boolean().optional(),
  linkedPrs: z
    .array(
      z.object({
        url: z.string(),
        dismissed: z.literal(true).optional(),
        own: z.literal(true).optional(),
      })
    )
    .optional(),
  linkedPrsWindow: z.literal(true).optional(),
  branches: z.array(z.string()).optional(),
});

export type WorkStatus = z.infer<typeof WorkStatusSchema>;
export type Place = z.infer<typeof PlaceSchema>;
export type WorkRef = z.infer<typeof WorkRefSchema>;
export type WorkSummary = z.infer<typeof WorkSummarySchema>;
export type WorkStarted = z.infer<typeof WorkStartedSchema>;
export type PlaceGroup = z.infer<typeof PlaceGroupSchema>;
export type WorkRejection = z.infer<typeof WorkRejectionSchema>;
export type WorkDetail = z.infer<typeof WorkDetailSchema>;
export type WorkInput = z.infer<typeof WorkInputSchema>;
export type WorkExchangeEntry = z.infer<typeof WorkExchangeEntrySchema>;
export type Rejected = {
  ok: false;
  reason: WorkRejection;
  detail: string;
  retryAt?: number;
  notSent?: true;
  uncertainDesktopInputId?: string;
  clientMessageId?: string;
  prepared?: WorkStarted;
};
export type Result<T> = { ok: true; value: T; records?: string[] } | Rejected;

export type WorkVerb =
  | 'find'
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
  | 'compact'
  | 'archive'
  | 'unarchive';
export type WorkTurnFact = z.infer<typeof WorkTurnFactSchema>;
export type WorkWithdrawal = {
  queuedSubmissionId: string;
  withdrawn: boolean;
  reason?: 'not_queued';
};

export type ArchiveAdmission = () => Rejected | null | Promise<Rejected | null>;
export type ArchiveInputCheck = () => Promise<Rejected | null>;

export interface FindQuery {
  all?: true;
  strict?: true;
  id?: string;
  idPrefix?: string;
  text?: string;
  folder?: string;
  location?: string;
  includeClosed: boolean;
  limit: number;
}

export interface StartRequest {
  reserveCheckout?: (folder: string) => Promise<void>;
  todoId?: string;
  sessionTitle?: string;
  prepareFolder?: () =>
    | { value: string }
    | { reason: Rejected }
    | Promise<{ value: string } | { reason: Rejected }>;
  inPlace?: boolean;
  exclusiveWorkspace?: true | 'auto';
  place: Place;
  title: string;
  message: string;
  createFolder?: boolean;
  provenance?: boolean;
  preparation?: z.infer<typeof workStartPreparation.schema>;
  model?: string;
  provider?: string;
  effort?: string;
  permissionMode?: NeoWorkerPermissionMode;
  copilotClient?: z.infer<typeof CopilotStartClientSchema>;
}

export interface DriverCheck {
  check(): unknown;
  close?(): Promise<void>;
}

export interface WorkCallContext {
  beforeHandoff?: (started: WorkStarted) => Promise<void>;
  from: string;
  caller: OperationCaller;
  idempotencyKey?: string;
  noReply?: true;
}

export type WorkRenamed = { renamed: true; title: string };

export const WorkArchivedSchema = z.object({
  archived: z.boolean(),
  worktree: z
    .object({
      directory: z.string().min(1),
      removed: z.boolean(),
      reason: z.string().optional(),
      recoveryDirectory: z.string().min(1).optional(),
    })
    .optional(),
});
export type WorkArchived = z.infer<typeof WorkArchivedSchema>;

export const WorkUnarchivedSchema = z.object({
  unarchived: z.boolean(),
  worktreeBaseBranch: z.string().optional(),
});
export type WorkUnarchived = z.infer<typeof WorkUnarchivedSchema>;

export interface WorkSessionFact {
  id: string;
  name: string;
  status: WorkStatus;
  archived?: boolean;
  lastActivityAt: number;
}

export interface WorkUsageSource {
  readonly source: UsageSourceId;
  readonly sessionIds?: (
    refIds: readonly string[]
  ) => Promise<ReadonlyMap<string, readonly string[]>>;
}

export interface WorkAdapter {
  readonly id: string;
  readonly copilotClients?: readonly z.infer<typeof CopilotClientSchema>[];
  readonly capabilities: readonly WorkVerb[];
  readonly steerBehavior?: 'best_effort';
  readonly unsupportedCapabilities?: Partial<Record<WorkVerb, string>>;
  readonly resolveStartConfiguration?: (
    request: StartRequest
  ) => Promise<Result<
    z.infer<typeof workStartConfiguration.schema> & { provider?: string }
  > | null>;
  readonly startModels?: () => Promise<
    Parameters<typeof workStartConfiguration.select>[1] | undefined
  >;
  readonly identity?: AdapterIdentity;
  readonly usageSource?: WorkUsageSource;
  readonly supportsStartPreparation?: boolean;
  readonly permissionModes?: readonly NeoWorkerPermissionMode[];
  find(query: FindQuery): PlaceGroup[] | Promise<PlaceGroup[]>;
  readonly sessions?: () => Promise<readonly WorkSessionFact[]>;
  readonly readInput?: (sessionId: string, marker: string) => Promise<WorkTurn | null>;
  readonly readTurns?: (
    sessionId: string,
    around: string | undefined,
    before: number,
    after: number,
    cursor?: WorkTurnPage['nextCursor']
  ) => WorkTurnPage | null | Promise<WorkTurnPage | null>;
  readonly start?: (
    request: StartRequest,
    context: WorkCallContext
  ) => Promise<Result<WorkStarted>>;
  readonly turns?: (
    ref: WorkRef,
    cursor?: string,
    limit?: number
  ) => Promise<Result<{ turns: WorkTurnFact[] }>>;
  readonly send?: (
    ref: WorkRef,
    message: string,
    context: WorkCallContext
  ) => Promise<Result<WorkDelivery>>;
  readonly rename?: (
    ref: WorkRef,
    title: string,
    context: WorkCallContext
  ) => Promise<Result<WorkRenamed>>;
  readonly steer?: WorkAdapter['send'];
  readonly queue?: WorkAdapter['send'];
  readonly withdraw?: (
    ref: WorkRef,
    queuedSubmissionId: string,
    context: WorkCallContext
  ) => Promise<Result<WorkWithdrawal>>;
  readonly status?: (
    ref: WorkRef,
    since?: number,
    receipt?: WorkDelivery['receipt']
  ) => Promise<Result<WorkDetail>>;
  readonly stop?: (ref: WorkRef, context: WorkCallContext) => Promise<Result<{ stopped: boolean }>>;
  readonly remoteControl?: (
    ref: WorkRef,
    context?: WorkCallContext
  ) => Promise<Result<RemoteControlWorkValue>>;
  readonly compact?: (
    ref: WorkRef,
    context: WorkCallContext,
    expectedTurnId?: string
  ) => Promise<Result<{ compacted: boolean; turnId?: string }>>;
  readonly cacheUntil?: (ref: WorkRef) => Promise<number | null>;
  readonly archive?: (
    ref: WorkRef,
    admit: ArchiveAdmission,
    protection?: WorktreeProtection,
    admitRelated?: (ref: WorkRef) => Promise<boolean>,
    checkInput?: ArchiveInputCheck,
    byHuman?: boolean,
    releaseCheckout?: string,
    onArchived?: () => Promise<void>
  ) => Promise<Result<WorkArchived>>;
  readonly unarchive?: (ref: WorkRef) => Promise<Result<WorkUnarchived>>;
}
