import { generateUUID } from '@hyperneo/shared';
import type { SDKUserMessage } from '@hyperneo/shared/sdk';
import {
  digestGroupKind,
  essenceTime,
  renderEventBlock,
  validEpochMs,
  type DigestGroupKind,
  type DigestRenderOptions,
  type ExternalEventEssenceEntry,
} from '../../../daemon/src/lib/external-events/deferred-event-digest.ts';

interface DigestGroup {
  kind: DigestGroupKind;
  key: string;
  events: ExternalEventEssenceEntry[];
}

function digestGroupKey(entry: ExternalEventEssenceEntry, kind: DigestGroupKind): string {
  const scope = `${entry.repo ?? ''}|${entry.prNumber ?? entry.prUrl ?? ''}`;
  switch (kind) {
    case 'check':
      return `check|${scope}|${entry.checkName ?? `event ${entry.eventId}`}`;
    case 'review':
      return `review|${scope}|${entry.inReplyToId ?? entry.commentId ?? entry.eventId}`;
    case 'pr_comment':
      return `pr_comment|${scope}|${entry.commentId ?? entry.eventId}`;
    case 'state':
      return `state|${scope}`;
    case 'reaction':
      if (!entry.body && !entry.actor) return `reaction|${scope}|event ${entry.eventId}`;
      return `reaction|${scope}|${entry.body ?? ''}|${entry.actor ?? ''}`;
    case 'other':
      return `other|${entry.topic}|${
        entry.reviewId ?? entry.context ?? entry.threadId ?? `event ${entry.eventId}`
      }`;
  }
}

function orderTime(entry: ExternalEventEssenceEntry): number {
  const eventTime = essenceTime(entry);
  if (!Number.isNaN(eventTime)) return eventTime;
  return typeof entry.receivedAt === 'number' ? validEpochMs(entry.receivedAt) : Number.NaN;
}

const DIGEST_GROUP_ORDER: DigestGroupKind[] = [
  'check',
  'review',
  'pr_comment',
  'state',
  'reaction',
  'other',
];

function renderDigestGroup(
  group: DigestGroup,
  includeDate: boolean,
  options: DigestRenderOptions = {}
): string {
  const events = group.events;
  const latest = events[events.length - 1];
  if (!latest) return '';
  return renderEventBlock(latest, { ...options, includeDate, count: events.length, events });
}

function digestHeader(
  events: ExternalEventEssenceEntry[],
  droppedEventCount: number,
  title?: string
): string {
  const prNumbers = [
    ...new Set(
      events.map((entry) => entry.prNumber).filter((n): n is number => typeof n === 'number')
    ),
  ].sort((a, b) => a - b);
  const repos = [
    ...new Set(events.map((entry) => entry.repo).filter((r): r is string => !!r)),
  ].sort();
  let scope = '';
  if (prNumbers.length === 1) scope = `, PR #${prNumbers[0]}`;
  else if (prNumbers.length > 1) scope = `, PRs ${prNumbers.map((n) => `#${n}`).join(', ')}`;
  else if (repos.length === 1) scope = `, ${repos[0]}`;
  const total = events.length + droppedEventCount;
  const eventWord = total === 1 ? 'event' : 'events';
  return `${title ?? 'External events while you were working'} (${total} ${eventWord}${scope}):`;
}

export function orderEssencesByOccurrence(
  entries: ExternalEventEssenceEntry[]
): ExternalEventEssenceEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const at = orderTime(a.entry);
      const bt = orderTime(b.entry);
      const av = Number.isNaN(at) ? Number.NEGATIVE_INFINITY : at;
      const bv = Number.isNaN(bt) ? Number.NEGATIVE_INFINITY : bt;
      return av - bv || a.index - b.index;
    })
    .map((item) => item.entry);
}

export function buildExternalEventDigestMessage(
  events: ExternalEventEssenceEntry[],
  options?: {
    droppedEventCount?: number;
    title?: string;
    renderAllReviewBodies?: boolean;
  }
): string {
  if (events.length === 0) return '';
  const droppedEventCount = options?.droppedEventCount ?? 0;
  const ordered = orderEssencesByOccurrence(events);
  const includeDate =
    new Set(
      ordered
        .map((entry) => essenceTime(entry))
        .filter((ms) => !Number.isNaN(ms))
        .map((ms) => new Date(ms).toISOString().slice(0, 10))
    ).size > 1;
  const groups = new Map<string, DigestGroup>();
  for (const entry of ordered) {
    const kind = digestGroupKind(entry);
    const key = digestGroupKey(entry, kind);
    const existing = groups.get(key);
    if (existing) existing.events.push(entry);
    else groups.set(key, { kind, key, events: [entry] });
  }
  const lines: string[] = [];
  for (const kind of DIGEST_GROUP_ORDER) {
    for (const group of groups.values()) {
      if (group.kind === kind) lines.push(renderDigestGroup(group, includeDate, { ...options }));
    }
  }
  const footer =
    droppedEventCount > 0
      ? [
          `${droppedEventCount} older events were omitted from this summary (over the event bound) and may still need attention.`,
        ]
      : [];
  return [digestHeader(ordered, droppedEventCount, options?.title), ...lines, ...footer].join('\n');
}

export function buildSyntheticExternalEventMessage(
  sessionId: string,
  text: string,
  uuid: string = generateUUID()
): SDKUserMessage {
  return {
    type: 'user',
    uuid: uuid as SDKUserMessage['uuid'],
    session_id: sessionId,
    parent_tool_use_id: null,
    isSynthetic: true,
    inputKind: 'system',
    message: { role: 'user', content: [{ type: 'text', text }] },
  } as SDKUserMessage;
}
