import type {
  MessageContent,
  MessageInputKind,
  ReferenceMetadata,
  ReferenceType,
} from '@hyperneo/shared';
import { MAX_IMAGE_BASE64_SIZE } from '../session/message-persistence.ts';
import type { MailboxAddress } from './address.ts';
import { WORKER_REPORT_KINDS } from '@hyperneo/shared/types/worker-report';
import { createUlid, decodeUlidTimestamp, isUlid } from './ulid.ts';

export interface MailboxEntryPolicy {
  ttlMs: number;
  maxAttempts: number;
  priority: number;
}

export const DEFAULT_MAILBOX_ENTRY_POLICY: MailboxEntryPolicy = {
  ttlMs: 24 * 60 * 60 * 1000,
  maxAttempts: 5,
  priority: 0,
};

export type MailboxMessageContent = string | MessageContent[];

export const MAILBOX_FAILURE_ATTENTION = 'mailbox.failure';
export const WORK_HANDOFF_ATTENTION = 'work.handoff';
type MailboxAttentionKind = typeof MAILBOX_FAILURE_ATTENTION | typeof WORK_HANDOFF_ATTENTION;

export type MailboxMessage = {
  type: 'user';
  message: { role?: 'user'; content: MailboxMessageContent };
  parent_tool_use_id: null;
  priority?: 'now' | 'next' | 'later';
  inputKind?: MessageInputKind;
  taskKickoff?: boolean;
  workerReportKind?: (typeof WORKER_REPORT_KINDS)[number];
  neoWakeEvent?: boolean;
  neoAttentionKind?: MailboxAttentionKind;
  neoBatchContent?: MailboxMessageContent;
  referenceMetadata?: ReferenceMetadata;
};

export type MailboxDeliveryMode = 'immediate' | 'defer';

export type MailboxEntry = {
  id: string;
  to: MailboxAddress;
  origin: string;
  message: MailboxMessage;
  messageUuid?: string;
  status: 'enqueued';
  policy: MailboxEntryPolicy;
  deliveryMode: MailboxDeliveryMode;
};

export function mailboxEntryExpired(entry: MailboxEntry, now: number): boolean {
  return now - decodeUlidTimestamp(entry.id) > entry.policy.ttlMs;
}

const MAILBOX_MESSAGE_PRIORITIES: readonly MailboxMessage['priority'][] = ['now', 'next', 'later'];
const MAILBOX_CONTENT_REASON =
  'message.content must be a non-empty string or a non-empty array of text or image blocks';
const MAILBOX_IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
const MAILBOX_REFERENCE_TYPES: readonly ReferenceType[] = ['file', 'folder'];
const RETIRED_REFERENCE_TYPES: readonly unknown[] = ['task', 'goal'];
const MAILBOX_INPUT_KINDS: readonly MessageInputKind[] = ['task', 'human', 'system'];

function isMailboxDeliveryMode(value: unknown): value is MailboxDeliveryMode {
  return value === 'immediate' || value === 'defer';
}

function projectContentBlock(block: MessageContent | null | undefined): MessageContent | null {
  if (block === null || block === undefined) return null;
  if (block.type === 'text') {
    return typeof block.text === 'string' && block.text.length > 0
      ? { type: 'text', text: block.text }
      : null;
  }
  if (block.type !== 'image') return null;
  const source = block.source;
  if (
    source?.type !== 'base64' ||
    !MAILBOX_IMAGE_MEDIA_TYPES.includes(source.media_type) ||
    typeof source.data !== 'string' ||
    source.data.length === 0 ||
    source.data.length > MAX_IMAGE_BASE64_SIZE
  ) {
    return null;
  }
  return {
    type: 'image',
    source: { type: 'base64', media_type: source.media_type, data: source.data },
  };
}

function projectReferenceMetadata(value: ReferenceMetadata): ReferenceMetadata | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const projected: ReferenceMetadata = {};
  for (const [token, metadata] of Object.entries(value)) {
    if (RETIRED_REFERENCE_TYPES.includes((metadata as { type?: unknown } | null)?.type)) continue;
    if (
      typeof metadata !== 'object' ||
      metadata === null ||
      Array.isArray(metadata) ||
      !MAILBOX_REFERENCE_TYPES.includes(metadata.type) ||
      typeof metadata.id !== 'string' ||
      metadata.id.length === 0 ||
      typeof metadata.displayText !== 'string' ||
      metadata.displayText.length === 0 ||
      (metadata.status !== undefined && typeof metadata.status !== 'string')
    ) {
      return null;
    }
    projected[token] = {
      type: metadata.type,
      id: metadata.id,
      displayText: metadata.displayText,
      ...(metadata.status !== undefined ? { status: metadata.status } : {}),
    };
  }
  return projected;
}

export type MailboxMessageProjection = { message: MailboxMessage } | { reason: string };

export function toMailboxMessage(message: MailboxMessage): MailboxMessageProjection {
  if (message?.type !== 'user') return { reason: 'message.type must be "user"' };
  if (message.parent_tool_use_id !== null) {
    return { reason: 'message.parent_tool_use_id must be null' };
  }
  if (message.priority !== undefined && !MAILBOX_MESSAGE_PRIORITIES.includes(message.priority)) {
    return { reason: 'message.priority must be one of "now", "next", "later"' };
  }
  if (message.inputKind !== undefined && !MAILBOX_INPUT_KINDS.includes(message.inputKind)) {
    return { reason: 'message.inputKind must be one of "task", "human", "system"' };
  }
  if (message.taskKickoff !== undefined && typeof message.taskKickoff !== 'boolean') {
    return { reason: 'message.taskKickoff must be a boolean' };
  }
  if (
    message.workerReportKind !== undefined &&
    !WORKER_REPORT_KINDS.includes(message.workerReportKind)
  ) {
    return { reason: 'message.workerReportKind must be done, blocked, question or failed' };
  }
  const content = message.message?.content;
  let projected: { role?: 'user'; content: MailboxMessageContent } | null = null;
  if (typeof content === 'string') {
    projected = content.length > 0 ? { content } : null;
  } else if (Array.isArray(content)) {
    const blocks: MessageContent[] = [];
    for (let index = 0; index < content.length; index += 1) {
      const block = projectContentBlock(content[index]);
      if (block === null) return { reason: MAILBOX_CONTENT_REASON };
      blocks.push(block);
    }
    projected = blocks.length > 0 ? { content: blocks } : null;
  }
  if (projected === null) return { reason: MAILBOX_CONTENT_REASON };
  if (message.message?.role === 'user') projected.role = 'user';
  const referenceMetadata =
    message.referenceMetadata === undefined
      ? undefined
      : projectReferenceMetadata(message.referenceMetadata);
  if (referenceMetadata === null) {
    return { reason: 'message.referenceMetadata must contain valid reference metadata' };
  }
  return {
    message: {
      type: 'user',
      message: projected,
      parent_tool_use_id: null,
      ...(message.priority !== undefined ? { priority: message.priority } : {}),
      ...(message.inputKind !== undefined ? { inputKind: message.inputKind } : {}),
      ...(message.taskKickoff === true ? { taskKickoff: true } : {}),
      ...(message.workerReportKind ? { workerReportKind: message.workerReportKind } : {}),
      ...(message.neoWakeEvent === true ? { neoWakeEvent: true } : {}),
      ...(message.neoAttentionKind === MAILBOX_FAILURE_ATTENTION ||
      message.neoAttentionKind === WORK_HANDOFF_ATTENTION
        ? { neoAttentionKind: message.neoAttentionKind }
        : {}),
      ...(message.neoBatchContent !== undefined
        ? { neoBatchContent: message.neoBatchContent }
        : {}),
      ...(referenceMetadata !== undefined ? { referenceMetadata } : {}),
    },
  };
}

export type MailboxProjection<T> = { value: T } | { reason: string };

export function mailboxMessageIsSynthetic(origin: string, message: MailboxMessage): boolean {
  return origin !== 'chat' && message.inputKind !== 'human';
}

export function toMailboxPolicy(
  partial: Partial<MailboxEntryPolicy> | undefined
): MailboxProjection<MailboxEntryPolicy> {
  const source = partial ?? {};
  const ttlMs = source.ttlMs === undefined ? DEFAULT_MAILBOX_ENTRY_POLICY.ttlMs : source.ttlMs;
  const maxAttempts =
    source.maxAttempts === undefined
      ? DEFAULT_MAILBOX_ENTRY_POLICY.maxAttempts
      : source.maxAttempts;
  const priority =
    source.priority === undefined ? DEFAULT_MAILBOX_ENTRY_POLICY.priority : source.priority;

  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) {
    return { reason: 'policy.ttlMs must be a positive integer' };
  }
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    return { reason: 'policy.maxAttempts must be a positive integer' };
  }
  if (!Number.isSafeInteger(priority) || priority < 0) {
    return { reason: 'policy.priority must be a non-negative integer' };
  }

  return { value: { ttlMs, maxAttempts, priority } };
}

function isEncodable(value: string): boolean {
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

function toMailboxAddress(to: MailboxAddress): MailboxProjection<MailboxAddress> {
  if (to?.kind === 'session') {
    return typeof to.sessionId === 'string' && to.sessionId.length > 0 && isEncodable(to.sessionId)
      ? { value: { kind: 'session', sessionId: to.sessionId } }
      : { reason: 'to.sessionId must be a non-empty string' };
  }
  if (to?.kind === 'agent') {
    if (typeof to.spaceId !== 'string' || to.spaceId.length === 0 || !isEncodable(to.spaceId)) {
      return { reason: 'to.spaceId must be a non-empty string' };
    }
    if (
      typeof to.handle !== 'string' ||
      to.handle.length === 0 ||
      !isEncodable(to.handle) ||
      to.handle.includes('/')
    ) {
      return { reason: 'to.handle must be a non-empty string without "/"' };
    }
    if (
      to.taskId !== undefined &&
      (typeof to.taskId !== 'string' || to.taskId.length === 0 || !isEncodable(to.taskId))
    ) {
      return { reason: 'to.taskId must be a non-empty string' };
    }
    if (
      to.node !== undefined &&
      (typeof to.node !== 'string' || to.node.length === 0 || !isEncodable(to.node))
    ) {
      return { reason: 'to.node must be a non-empty string' };
    }
    return {
      value: {
        kind: 'agent',
        spaceId: to.spaceId,
        handle: to.handle,
        ...(to.taskId !== undefined ? { taskId: to.taskId } : {}),
        ...(to.node !== undefined ? { node: to.node } : {}),
      },
    };
  }
  return { reason: 'to.kind must be "session" or "agent"' };
}

export function createMailboxEntry(args: {
  to: MailboxAddress;
  message: MailboxMessage;
  origin: string;
  policy?: Partial<MailboxEntryPolicy>;
  deliveryMode?: MailboxDeliveryMode;
  messageUuid?: string;
}): MailboxEntry {
  const projectedTo = toMailboxAddress(args.to);
  if ('reason' in projectedTo) throw new TypeError(projectedTo.reason);
  const projectedMessage = toMailboxMessage(args.message);
  if ('reason' in projectedMessage) throw new TypeError(projectedMessage.reason);
  if (typeof args.origin !== 'string' || args.origin.length === 0) {
    throw new TypeError('origin must be a non-empty string');
  }
  if (args.deliveryMode !== undefined && !isMailboxDeliveryMode(args.deliveryMode)) {
    throw new TypeError('deliveryMode must be "immediate" or "defer"');
  }
  if (args.messageUuid !== undefined && !isNonEmptyString(args.messageUuid)) {
    throw new TypeError('messageUuid must be a non-empty string');
  }
  const projectedPolicy = toMailboxPolicy(args.policy);
  if ('reason' in projectedPolicy) throw new TypeError(projectedPolicy.reason);
  return {
    id: createUlid(),
    to: projectedTo.value,
    origin: args.origin,
    message: projectedMessage.message,
    ...(args.messageUuid !== undefined ? { messageUuid: args.messageUuid } : {}),
    status: 'enqueued',
    policy: projectedPolicy.value,
    deliveryMode: args.deliveryMode ?? 'immediate',
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isAddressField(value: unknown): value is string {
  if (!isNonEmptyString(value)) return false;
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

function projectStoredAddress(value: unknown): MailboxAddress | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.kind === 'session') {
    const sessionId = record.sessionId;
    if (!isAddressField(sessionId)) return null;
    return { kind: 'session', sessionId };
  }
  if (record.kind === 'agent') {
    const spaceId = record.spaceId;
    const handle = record.handle;
    const taskId = record.taskId;
    const node = record.node;
    if (!isAddressField(spaceId)) return null;
    if (!isAddressField(handle) || handle.includes('/')) return null;
    if (taskId !== undefined && !isAddressField(taskId)) return null;
    if (node !== undefined && !isAddressField(node)) return null;
    return {
      kind: 'agent',
      spaceId,
      handle,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(node !== undefined ? { node } : {}),
    };
  }
  return null;
}

export function parseMailboxEntry(
  raw: Record<string, unknown> | null | undefined
): MailboxEntry | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const id = raw.id;
  if (typeof id !== 'string' || !isUlid(id)) return null;
  const to = projectStoredAddress(raw.to);
  if (to === null) return null;
  const origin = raw.origin;
  if (!isNonEmptyString(origin)) return null;
  const message = toMailboxMessage(raw.message as MailboxMessage);
  if ('reason' in message) return null;
  if (raw.status !== 'enqueued') return null;
  const policySource = raw.policy;
  if (typeof policySource !== 'object' || policySource === null || Array.isArray(policySource)) {
    return null;
  }
  const policyRecord = policySource as Record<string, unknown>;
  if (
    policyRecord.ttlMs === undefined ||
    policyRecord.maxAttempts === undefined ||
    policyRecord.priority === undefined
  ) {
    return null;
  }
  const policy = toMailboxPolicy(policyRecord as Partial<MailboxEntryPolicy>);
  if ('reason' in policy) return null;
  const deliveryMode = raw.deliveryMode;
  if (deliveryMode !== undefined && !isMailboxDeliveryMode(deliveryMode)) {
    return null;
  }
  const messageUuid = raw.messageUuid;
  if (messageUuid !== undefined && !isNonEmptyString(messageUuid)) {
    return null;
  }
  return {
    id,
    to,
    origin,
    message: message.message,
    ...(messageUuid !== undefined ? { messageUuid } : {}),
    status: 'enqueued',
    policy: policy.value,
    deliveryMode: deliveryMode ?? 'immediate',
  };
}
