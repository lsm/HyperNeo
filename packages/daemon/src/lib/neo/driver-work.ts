import type { NeoPlanSubject } from '@hyperneo/shared/types/neo-ask';
import { parseThinking } from '@hyperneo/shared/thinking';
import { planNeoWorkerName } from './worker-name.ts';
import {
  fillPrompt,
  NEO_WORK_GOAL,
  NEO_WORK_GOAL_ASKED,
  NEO_WORK_GOAL_DONE_WHEN,
  NEO_WORK_GOAL_REMAINING,
  NEO_WORK_REPLY,
  NEO_WORK_REPLY_COMMAND,
  NEO_WORK_REPLY_REPORT,
} from '@hyperneo/prompts';
import type { NeoWork } from '@hyperneo/shared/types/neo-context';
import { type NeoWorkGoal } from '@hyperneo/shared/types/neo-snapshot';
import { z } from 'zod';
import { workStartConfiguration } from '../drivers/start-configuration.ts';
import {
  type AdapterIdentity,
  CopilotStartClientSchema,
  PlaceSchema,
  type Place,
  type WorkDelivery,
  WorkDeliverySchema,
  type WorkExchangeEntry,
  WorkExchangeEntrySchema,
  type WorkInput,
  WorkInputEvidenceSchema,
  WorkInputReceiptSchema,
  WorkInputSchema,
  type WorkRef,
  WorkRefSchema,
  type WorkStatus,
  WorkStatusSchema,
  WorkTurnEndSchema,
  type WorkTurnQuestion,
  WorkTurnQuestionSchema,
} from '../drivers/types.ts';
import { isBusyWork } from '../drivers/work-operations.ts';
import { repliesByCommand } from '../messaging/session-reply.ts';
import type { OperationOutcome } from '../operations/invoke.ts';
import type { OperationCaller } from '../operations/registry.ts';
import { NeoReadWorkTarget } from './read-work.ts';

const NeoStartWorkTarget = z.object({
  verb: z.literal('start'),
  sessionTitle: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'For a Codex start, set a generic sessionTitle, never the task title. When omitted, the driver assigns the next free generic project name.'
    ),
  adapter: z.string().min(1).max(80),
  provider: z.string().trim().min(1).max(200).optional(),
  copilotClient: CopilotStartClientSchema.optional(),
  name: z.string().trim().min(1).max(80).optional(),
  place: PlaceSchema.optional(),
  createFolder: z.boolean().optional(),
  preparationParameters: z
    .record(z.string(), z.json())
    .optional()
    .describe('Parameters for the linked ask pack preparation stage.'),
  sandbox: z
    .boolean()
    .optional()
    .describe(
      'Ask for the OS worker sandbox (writes limited to the work folder), e.g. for untrusted or external code. Applies when the human set the worker sandbox to on-demand.'
    ),
  ...workStartConfiguration.schema.shape,
});

export const NeoMoveTarget = NeoStartWorkTarget.pick({
  adapter: true,
  provider: true,
  model: true,
  effort: true,
})
  .required()
  .strict();

export type NeoMoveTarget = z.infer<typeof NeoMoveTarget>;

const NeoSendWorkTarget = z.object({
  verb: z.literal('send'),
  ref: WorkRefSchema,
  preparationParameters: NeoStartWorkTarget.shape.preparationParameters,
  sandbox: NeoStartWorkTarget.shape.sandbox,
  provider: NeoStartWorkTarget.shape.provider,
  ...workStartConfiguration.schema.shape,
});

export const NeoTodoTargetSchema = z.discriminatedUnion('verb', [
  NeoStartWorkTarget,
  NeoSendWorkTarget,
]);

export type NeoTodoTarget = z.infer<typeof NeoTodoTargetSchema>;

export const NeoTodoAddTargetSchema = z.discriminatedUnion('verb', [
  NeoStartWorkTarget,
  NeoSendWorkTarget,
  z.object({ verb: z.literal('bind'), ref: WorkRefSchema }),
]);

export type NeoTodoAddTarget = z.infer<typeof NeoTodoAddTargetSchema>;

type TargetEffortFields = { verb?: unknown; adapter?: unknown; ref?: unknown; effort?: unknown };

export function canonicalNeoTarget<T extends TargetEffortFields | undefined>(
  target: T
): { value: T } | { reason: string } {
  if (target?.effort === undefined) return { value: target };
  const ref = target.verb === 'send' ? target.ref : undefined;
  const adapter =
    target.verb === 'start'
      ? target.adapter
      : ref && typeof ref === 'object' && 'adapter' in ref && ref.adapter;
  if (adapter !== 'hyperneo') return { value: target };
  const effort = parseThinking(target.effort);
  return effort === undefined
    ? { reason: `unsupported_thinking: Unknown HyperNeo effort ${String(target.effort)}.` }
    : { value: { ...target, effort } };
}

export function neoTargetForStorage<T extends TargetEffortFields>(target: T): T {
  const canonical = canonicalNeoTarget(target);
  return 'value' in canonical ? canonical.value : target;
}

export async function neoTargetIdentityRefusal(
  target: NeoTodoAddTarget | undefined,
  identity: (adapter: string, daemon?: string) => Promise<AdapterIdentity | undefined>
): Promise<string | null> {
  if (!target || target.verb === 'bind') return null;
  const adapter = target.verb === 'start' ? target.adapter : target.ref.adapter;
  const facts = await identity(
    adapter,
    target.verb === 'start' ? target.place?.daemon : target.ref.daemon
  );
  const gated = facts && workStartConfiguration.requireIdentity({ ...target, adapter }, facts);
  return gated && 'ok' in gated ? gated.detail : null;
}

export const NeoDriverTargetSchema = z.discriminatedUnion('verb', [
  NeoReadWorkTarget,
  NeoStartWorkTarget,
  NeoSendWorkTarget,
  z.object({ verb: z.literal('adopt'), ref: WorkRefSchema, boundAt: z.number().optional() }),
]);

export type NeoDriverTarget = z.infer<typeof NeoDriverTargetSchema>;
export type NeoDeliveryTarget =
  | (Extract<NeoDriverTarget, { verb: 'start' }> & {
      planStepIds?: string[];
      planSubject?: NeoPlanSubject;
      role?: 'do';
    })
  | Extract<NeoDriverTarget, { verb: 'send' }>;
const DriverReplySchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    value: z.union([z.object({ ref: WorkRefSchema }).passthrough(), WorkDeliverySchema]),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.string(),
    detail: z.string(),
    retryAt: z.number().optional(),
    clientMessageId: z.string().min(1).optional(),
    notSent: z.literal(true).optional(),
  }),
]);

export function neoWorkerReply(todoId = '', adapter = 'hyperneo'): string {
  const route = repliesByCommand(adapter) ? NEO_WORK_REPLY_COMMAND : NEO_WORK_REPLY_REPORT;
  return fillPrompt(NEO_WORK_REPLY, {
    REPLY_ROUTE: fillPrompt(route, { TODO_ID: todoId }),
  });
}

export function withWorkGoal(
  instruction: string,
  goal: NeoWorkGoal | null,
  guidance: readonly string[] = [],
  reply = neoWorkerReply()
): string {
  if (!goal?.goal && !goal?.doneWhen) return withTail(instruction, ['', reply]);
  return withTail(instruction, [
    '',
    NEO_WORK_GOAL,
    ...(goal.goal ? [fillPrompt(NEO_WORK_GOAL_ASKED, { goal: goal.goal })] : []),
    ...(goal.doneWhen ? [fillPrompt(NEO_WORK_GOAL_DONE_WHEN, { done_when: goal.doneWhen })] : []),
    ...guidance,
    NEO_WORK_GOAL_REMAINING,
    reply,
  ]);
}

function withTail(instruction: string, lines: readonly string[]): string {
  return [instruction, ...lines].join('\n');
}

export function driverWorkCall(
  target: Exclude<NeoDriverTarget, { verb: 'read' }>,
  work: Pick<NeoWork, 'title' | 'instruction'>,
  goal: NeoWorkGoal | null = null,
  formatGoal: (instruction: string, goal: NeoWorkGoal | null) => string = withWorkGoal,
  naming?: { place: Place; taken: readonly string[] }
): { name: 'work.start' | 'work.send'; input: Record<string, unknown> } {
  const message = formatGoal(work.instruction, goal);
  return target.verb === 'start'
    ? {
        name: 'work.start',
        input: {
          adapter: target.adapter,
          ...(target.copilotClient ? { copilotClient: target.copilotClient } : {}),
          place: target.place,
          title:
            target.name ??
            (target.place?.daemon
              ? work.title
              : planNeoWorkerName(
                  target.adapter,
                  target.place ?? naming?.place,
                  naming?.taken ?? []
                )),
          ...(target.sessionTitle ? { sessionTitle: target.sessionTitle } : {}),
          message,
          ...(target.createFolder ? { createFolder: true } : {}),
          ...(target.model ? { model: target.model } : {}),
          ...(target.provider ? { provider: target.provider } : {}),
          ...(target.effort ? { effort: target.effort } : {}),
        },
      }
    : {
        name: 'work.send',
        input: {
          ref: target.ref,
          message,
          ...(target.verb === 'send' && target.model ? { model: target.model } : {}),
          ...(target.verb === 'send' && target.provider ? { provider: target.provider } : {}),
          ...(target.verb === 'send' && target.effort ? { effort: target.effort } : {}),
        },
      };
}

export function driverWorkCaller(work: Pick<NeoWork, 'originSessionId'>): OperationCaller {
  return { source: 'internal', sessionId: work.originSessionId, role: 'neo' };
}

export function readDriverOutcome(
  target: NeoDriverTarget,
  outcome: OperationOutcome
):
  | {
      ref: WorkRef;
      link?: string;
      model?: string;
      effort?: string;
      startedAt?: number;
      queued?: true;
      receipt?: WorkDelivery['receipt'];
      delivery?: WorkDelivery;
    }
  | {
      failure: string;
      reason?: string;
      retryAt?: number;
      clientMessageId?: string;
      notSent?: true;
    } {
  if (outcome.kind === 'failed') return { failure: outcome.message };
  const reply = DriverReplySchema.safeParse(outcome.value);
  if (!reply.success) return { failure: 'The work operation returned an unusable reply.' };
  if (!reply.data.ok)
    return {
      failure: `${reply.data.reason}: ${reply.data.detail}`,
      reason: reply.data.reason,
      ...(reply.data.retryAt !== undefined ? { retryAt: reply.data.retryAt } : {}),
      ...(reply.data.clientMessageId ? { clientMessageId: reply.data.clientMessageId } : {}),
      ...(reply.data.notSent ? { notSent: true as const } : {}),
    };
  if ('ref' in reply.data.value) {
    const {
      ref,
      link,
      model,
      effort,
      lastActivityAt,
      receipt,
      status,
      watchHint,
      startedTurnId,
      delivery,
    } = reply.data.value as {
      ref: WorkRef;
      link?: unknown;
      model?: unknown;
      effort?: unknown;
      lastActivityAt?: unknown;
      receipt?: unknown;
      status?: unknown;
      watchHint?: unknown;
      startedTurnId?: unknown;
      delivery?: unknown;
    };
    if (status === 'needs_you' && receipt === undefined)
      return {
        failure: typeof watchHint === 'string' ? watchHint : 'The new session needs the human.',
        reason: 'needs_you',
      };
    const started = WorkInputReceiptSchema.safeParse(receipt);
    const reused = WorkDeliverySchema.safeParse(delivery);
    return {
      ref,
      ...(typeof link === 'string' ? { link } : {}),
      ...(typeof model === 'string' ? { model } : {}),
      ...(typeof effort === 'string' ? { effort } : {}),
      ...(typeof lastActivityAt === 'number' ? { startedAt: lastActivityAt } : {}),
      ...(started.success ? { receipt: started.data } : {}),
      ...(typeof startedTurnId === 'string' && startedTurnId
        ? { delivery: { delivered: true, startedTurnId } }
        : reused.success
          ? { delivery: reused.data }
          : {}),
    };
  }
  if (target.verb !== 'send') return { failure: 'work.start returned no reference.' };
  const { delivered, receipt, confirmedAt, unconfirmed, queuedSubmissionId } = reply.data.value;
  const queued =
    delivered === false && (queuedSubmissionId !== undefined || !unconfirmed || !receipt);
  return {
    ref: target.ref,
    delivery: reply.data.value,
    ...(queued ? { queued: true as const } : {}),
    ...(delivered && confirmedAt !== undefined ? { startedAt: confirmedAt } : {}),
    ...(receipt ? { receipt } : {}),
  };
}

export function readDriverIdentity(outcome: OperationOutcome) {
  const status = parseDriverStatusReply(outcome);
  if (!status?.ok) return null;
  const value = status.value;
  if (value.model === undefined && value.effort === undefined && !value.identityObservation)
    return null;
  return {
    model: typeof value?.model === 'string' ? value.model : null,
    effort: typeof value?.effort === 'string' ? value.effort : null,
  };
}

const DriverStatusSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    value: z
      .object({
        status: WorkStatusSchema,
        lastActivityAt: z.number(),
        lastReply: z.string().optional(),
        lastReplyAt: z.number().optional(),
        place: PlaceSchema.optional(),
        recentInputs: z.array(WorkInputSchema).optional(),
        exchange: z.array(WorkExchangeEntrySchema).optional(),
        exchangeCut: z.boolean().optional(),
        turnCutAt: z.number().nullable().optional(),
        execution: z.object({ directory: z.string() }).passthrough().optional(),
      })
      .passthrough(),
  }),
  z.object({ ok: z.literal(false), reason: z.string(), detail: z.string() }),
]);

type DriverStatusReply = z.infer<typeof DriverStatusSchema>;
type DriverStatus = Extract<DriverStatusReply, { ok: true }>['value'];

const parsedStatusReplies = new WeakMap<OperationOutcome, DriverStatusReply | null>();

function parseDriverStatusReply(outcome: OperationOutcome): DriverStatusReply | null {
  if (outcome.kind !== 'completed') return null;
  const cached = parsedStatusReplies.get(outcome);
  if (cached !== undefined) return cached;
  const reply = DriverStatusSchema.safeParse(outcome.value);
  const parsed = reply.success ? reply.data : null;
  parsedStatusReplies.set(outcome, parsed);
  return parsed;
}

function parseDriverStatus(outcome: OperationOutcome): DriverStatus | null {
  const reply = parseDriverStatusReply(outcome);
  return reply?.ok ? reply.value : null;
}

export const readDriverTurnCut = (outcome: OperationOutcome) =>
  parseDriverStatus(outcome)?.turnCutAt;

export function readDriverFolder(outcome: OperationOutcome): string | undefined {
  const status = parseDriverStatus(outcome);
  return status?.execution?.directory ?? status?.place?.folder;
}

export function readDriverHolds(outcome: OperationOutcome): boolean {
  const reply = parseDriverStatusReply(outcome);
  return reply?.ok ? isBusyWork(reply.value.status) : reply?.reason === 'busy';
}

export function readDriverLive(outcome: OperationOutcome): {
  status: WorkStatus;
  title?: string;
  lastActivityAt: number;
  lastReplyAt?: number;
  link?: string;
  remoteLink?: string;
  waitingFor?: string;
  turnQuestion?: WorkTurnQuestion;
} | null {
  const value = parseDriverStatus(outcome);
  if (!value) return null;
  const { status, title, lastActivityAt, lastReplyAt, link, remoteLink, waitingFor } = value as {
    status: WorkStatus;
    title?: unknown;
    lastActivityAt: number;
    lastReplyAt?: number;
    link?: unknown;
    remoteLink?: unknown;
    waitingFor?: unknown;
  };
  return {
    status,
    ...(typeof title === 'string' ? { title } : {}),
    lastActivityAt,
    ...(lastReplyAt !== undefined ? { lastReplyAt } : {}),
    ...(typeof link === 'string' ? { link } : {}),
    ...(typeof remoteLink === 'string' ? { remoteLink } : {}),
    ...(typeof waitingFor === 'string' ? { waitingFor } : {}),
    ...readTurnQuestion(value),
  };
}

function readTurnQuestion(value: unknown): { turnQuestion?: WorkTurnQuestion } {
  const parsed = WorkTurnQuestionSchema.safeParse(
    (value as { turnQuestion?: unknown }).turnQuestion
  );
  return parsed.success ? { turnQuestion: parsed.data } : {};
}

export const isWaitingOnPrompt = (live: { status: WorkStatus; turnQuestion?: WorkTurnQuestion }) =>
  live.status === 'needs_you' && (!live.turnQuestion || live.turnQuestion.answerInApp === true);

export function decideCardLiveStatus(
  session: {
    status: WorkStatus;
    lastActivityAt: number;
    lastReplyAt?: number;
    turnQuestion?: WorkTurnQuestion;
  },
  anchoredAt: number | null
): WorkStatus {
  if (session.status === 'failed' || session.status === 'stopped') return session.status;
  if (session.status === 'needs_you' && session.turnQuestion?.answerInApp) return 'needs_you';
  if (anchoredAt === null) return 'queued';
  const replied = session.lastReplyAt !== undefined && session.lastReplyAt > anchoredAt;
  return !replied && session.turnQuestion ? 'running' : session.status;
}

export const NEO_CARD_CONFIRM_MS = 24 * 60 * 60_000;

export function isNeoCardUnconfirmed(
  work: Pick<NeoWork, 'createdAt'>,
  sent: Pick<DriverSent, 'inputBefore'> | null,
  now: number
): boolean {
  return now - Math.max(work.createdAt, sent?.inputBefore ?? 0) >= NEO_CARD_CONFIRM_MS;
}

export function readDriverSendBaseline(
  outcome: OperationOutcome,
  sentAt: number,
  remote: boolean
): number | null {
  const fallback = remote ? null : sentAt;
  const value = parseDriverStatus(outcome);
  if (!value) return fallback;
  const { status, lastActivityAt } = value;
  return status === 'running' || isWaitingOnPrompt({ status, ...readTurnQuestion(value) })
    ? null
    : lastActivityAt;
}

export interface DriverSent {
  delivery?: WorkDelivery;
  inputBefore: number;
  opening: string;
  receipt?: WorkDelivery['receipt'];
}

export function messageOpening(message: string): string {
  return message.trim().split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 80);
}

export function readDriverInputs(outcome: OperationOutcome): WorkInput[] | null {
  return parseDriverStatus(outcome)?.recentInputs ?? null;
}

export function readDriverLastInputAt(outcome: OperationOutcome): number | null {
  const inputs = readDriverInputs(outcome);
  return inputs?.length ? Math.max(...inputs.map((input) => input.at)) : null;
}

export function readDriverSent(
  outcome: OperationOutcome,
  message: string,
  floor = 0
): DriverSent | null {
  const opening = messageOpening(message);
  if (!opening) return null;
  const inputs = readDriverInputs(outcome);
  return {
    inputBefore: inputs ? Math.max(0, ...inputs.map((input) => input.at)) : floor,
    opening,
  };
}

export function neoCardSent(
  stored: DriverSent | null,
  work: Pick<NeoWork, 'instruction' | 'createdAt'> | null
): DriverSent | null {
  const opening = work ? messageOpening(work.instruction) : '';
  return stored ?? (work && opening ? { inputBefore: work.createdAt, opening } : null);
}

export function readDriverLanded(
  outcome: OperationOutcome,
  sent: DriverSent | null
): number | null {
  if (!sent) return null;
  const landed = readDriverInputs(outcome)?.find(
    (input) => input.at > sent.inputBefore && input.text.includes(sent.opening)
  );
  return landed?.at ?? null;
}

export const NEO_DRIVER_NO_REPLY = 'It finished without a written reply.';
export const NEO_DRIVER_INCOMPLETE_REPLY =
  'Reply history is incomplete; the consumed turn has no verified terminal reply yet.';

export function readDriverActivity(
  outcome: OperationOutcome
): { status: string; lastActivityAt: number; lastReply?: string } | null {
  const value = parseDriverStatus(outcome);
  if (!value) return null;
  const { status, lastActivityAt, lastReply } = value;
  return { status, lastActivityAt, lastReply };
}

const EXCHANGE_REPORT_LIMIT = 12_000;

export function driverExchangeReport(
  exchange: readonly WorkExchangeEntry[] | undefined,
  cut: boolean,
  opening: string | null
): string | null {
  const entries = exchange ?? [];
  const own = entries.findIndex(
    (entry) =>
      entry.role === 'user' && !!opening && entry.text.replace(/\s+/g, ' ').includes(opening)
  );
  if (opening && own < 0) return null;
  const next = entries.findIndex((entry, index) => index > own && entry.role === 'user');
  const parts = (opening ? entries.slice(own + 1, next < 0 ? undefined : next) : entries)
    .filter((entry) => !opening || entry.role === 'agent')
    .map((entry) => `${entry.role === 'agent' ? 'Agent' : 'Input'}: ${entry.text}`);
  if (!parts.some((part) => part.startsWith('Agent: '))) return null;
  const head = cut ? ['(Earlier messages were not read; this is not the whole exchange.)'] : [];
  const whole = [...head, ...parts].join('\n\n');
  if (whole.length <= EXCHANGE_REPORT_LIMIT) return whole;
  const tail: string[] = [];
  let size = [...head, parts[0]].join('\n\n').length + 60;
  for (let index = parts.length - 1; index > 0; index--) {
    if (size + parts[index].length + 2 > EXCHANGE_REPORT_LIMIT) break;
    tail.unshift(parts[index]);
    size += parts[index].length + 2;
  }
  const trimmed = parts.length - 1 - tail.length;
  return [...head, parts[0], `(${trimmed} messages in between trimmed.)`, ...tail].join('\n\n');
}

type DriverInputAttribution =
  | {
      state: 'observed';
      replies: WorkExchangeEntry[];
      cut: boolean;
      replyAvailability?: 'complete' | 'incomplete';
      replyReport?: string;
      replyAt?: number;
    }
  | { state: 'pending' }
  | { state: 'unverified'; replyAvailability?: 'reply_unavailable' };

export function readDriverInputAttribution(
  outcome: OperationOutcome,
  receipt: WorkDelivery['receipt'] | undefined
): DriverInputAttribution | null {
  const value = receipt ? parseDriverStatus(outcome) : null;
  if (!receipt || !value) return null;
  const evidence = WorkInputEvidenceSchema.safeParse(value.inputEvidence);
  const found = evidence.success ? evidence.data : null;
  if (
    !found ||
    found.receipt.executionId !== receipt.executionId ||
    found.receipt.inputId !== receipt.inputId
  )
    return { state: 'unverified' };
  if (found.state !== 'observed')
    return found.state === 'pending'
      ? { state: 'pending' }
      : {
          state: 'unverified',
          ...(found.replyAvailability ? { replyAvailability: found.replyAvailability } : {}),
        };
  return {
    state: 'observed',
    replies: found.exchange.filter((entry) => entry.role === 'agent'),
    cut: found.exchangeCut,
    ...(found.replyAvailability ? { replyAvailability: found.replyAvailability } : {}),
    ...(found.replyReport !== undefined ? { replyReport: found.replyReport } : {}),
    ...(found.replyAt !== undefined ? { replyAt: found.replyAt } : {}),
  };
}

export function isDriverReplyComplete(
  outcome: OperationOutcome,
  receipt: WorkDelivery['receipt'] | undefined
): boolean {
  const found = readDriverInputAttribution(outcome, receipt);
  return found?.state === 'observed' && found.replyAvailability === 'complete';
}

export const NEO_WORK_LATER_REPLIES_CUT =
  '(Later replies were not read; this is not the whole exchange.)';

function attributedDriverReport(attribution: {
  replies: readonly WorkExchangeEntry[];
  cut: boolean;
  replyAvailability?: 'complete' | 'incomplete';
  replyReport?: string;
}): string | null {
  if (attribution.replyAvailability === 'incomplete') return NEO_DRIVER_INCOMPLETE_REPLY;
  if (attribution.replyReport !== undefined) return attribution.replyReport;
  const report = driverExchangeReport(attribution.replies, false, null);
  return report && attribution.cut ? `${report}\n\n${NEO_WORK_LATER_REPLIES_CUT}` : report;
}

function settleAttributedDriverWork(
  status: WorkStatus,
  attribution: Exclude<DriverInputAttribution, { state: 'unverified' }>
): { status: 'reported' | 'failed'; report: string } | null {
  const said = attribution.state === 'observed' ? attributedDriverReport(attribution) : null;
  if (status === 'done' && attribution.state === 'observed')
    return { status: 'reported', report: said ?? NEO_DRIVER_NO_REPLY };
  if (status === 'failed' || status === 'stopped')
    return {
      status: 'failed',
      report:
        attribution.state === 'pending'
          ? `It ${status} before it read the message.`
          : `It ${status}.${said ? ` ${said}` : ''}`,
    };
  return null;
}

export function readDriverTurnEnds(outcome: OperationOutcome) {
  const status = parseDriverStatus(outcome);
  const ends = z.array(WorkTurnEndSchema).safeParse(status?.turnEnds);
  return ends.success
    ? ends.data.map((turn) => ({ ...turn, senderMachine: status?.place?.machine }))
    : [];
}

export function readDriverFollowUp(
  outcome: OperationOutcome,
  since: number,
  sent: DriverSent | null = null
): string | null {
  const value = parseDriverStatus(outcome);
  if (!value || value.status === 'running' || value.status === 'queued') return null;
  const attribution = readDriverInputAttribution(outcome, sent?.receipt);
  if (
    attribution?.state === 'pending' ||
    (attribution?.state === 'unverified' && attribution.replyAvailability)
  )
    return null;
  if (attribution?.state === 'observed' && attribution.replyAvailability)
    return attribution.replyAvailability === 'complete' && (attribution.replyAt ?? 0) > since
      ? (attribution.replyReport ?? null)
      : null;
  if (attribution?.state === 'observed')
    return attributedDriverReport({
      ...attribution,
      replies: attribution.replies.filter((entry) => entry.at > since),
    });
  return null;
}

export function readDriverSettlement(
  _work: Pick<NeoWork, 'updatedAt'>,
  outcome: OperationOutcome,
  _now: number,
  _startedAt: number | null = null,
  _requireFresh = false,
  _opening: string | null = null,
  receipt?: WorkDelivery['receipt']
): { status: 'reported' | 'failed'; report: string } | null {
  const reply = parseDriverStatusReply(outcome);
  if (!reply) return null;
  if (!reply.ok) {
    return reply.reason === 'not_found'
      ? { status: 'failed', report: `The work is gone: ${reply.detail}` }
      : null;
  }
  const attribution = readDriverInputAttribution(outcome, receipt);
  return attribution && attribution.state !== 'unverified'
    ? settleAttributedDriverWork(reply.value.status, attribution)
    : null;
}
