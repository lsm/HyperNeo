import { externalEventTopicSuffix } from './event-tiers.ts';

export interface ExternalEventEssenceEntry {
  eventId: string;
  topic: string;
  eventType?: string;
  action?: string;
  actor?: string;
  repo?: string;
  prNumber?: number;
  prUrl?: string;
  externalUrl?: string;
  occurredAt?: string | number;
  body?: string;
  title?: string;
  state?: string;
  environment?: string;
  description?: string;
  merged?: boolean;
  mergedAt?: string;
  draft?: boolean;
  checkName?: string;
  conclusion?: string;
  commentId?: string;
  inReplyToId?: string;
  path?: string;
  line?: number;
  reviewId?: string;
  context?: string;
  threadId?: string;
  ruleName?: string;
  adminEnforced?: boolean;
  requiredApprovingReviewCount?: number;
  requireCodeOwnerReview?: boolean;
  requiredConversationResolutionLevel?: string;
  strictRequiredStatusChecksPolicy?: boolean;
  requiredStatusChecks?: unknown;
  changedFields?: unknown;
  receivedAt?: number;
}

const POLICY_VALUE_FIELDS = [
  'ruleName',
  'adminEnforced',
  'requiredApprovingReviewCount',
  'requireCodeOwnerReview',
  'requiredConversationResolutionLevel',
  'strictRequiredStatusChecksPolicy',
] as const;

export function validEpochMs(ms: number): number {
  if (!Number.isFinite(ms)) return Number.NaN;
  if (Number.isNaN(new Date(ms).getTime())) return Number.NaN;
  return ms;
}

export function essenceTime(entry: ExternalEventEssenceEntry): number {
  const raw: unknown = entry.occurredAt;
  if (typeof raw === 'number') return validEpochMs(raw);
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return validEpochMs(parsed);
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) return validEpochMs(numeric);
  }
  return Number.NaN;
}

function digestTimestamp(entry: ExternalEventEssenceEntry, includeDate = false): string {
  const ms = essenceTime(entry);
  if (Number.isNaN(ms)) return 'unknown time';
  const iso = new Date(ms).toISOString();
  return `${includeDate ? `${iso.slice(5, 10)} ` : ''}${iso.slice(11, 16)} UTC`;
}

function digestSnippet(body: string | undefined): string | null {
  if (!body) return null;
  const flattened = body.replace(/\s+/g, ' ').trim();
  if (flattened.length === 0) return null;
  return flattened;
}

const COMMENT_BODY_CHAR_CAP = 200000;

function commentBodyBlock(body: string | undefined): string | null {
  if (!body) return null;
  const text = body.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
  if (text.trim().length === 0) return null;
  const capped =
    text.length > COMMENT_BODY_CHAR_CAP
      ? `${text.slice(0, COMMENT_BODY_CHAR_CAP)}\n[comment body truncated at ${COMMENT_BODY_CHAR_CAP} characters]`
      : text;
  return capped
    .split('\n')
    .map((line) => (line.length === 0 ? line : `  ${line}`))
    .join('\n');
}

function digestLinkSuffix(entry: ExternalEventEssenceEntry): string {
  const url = entry.externalUrl ?? entry.prUrl;
  return url ? ` — ${url}` : '';
}

function digestEventIdSuffix(entry: ExternalEventEssenceEntry): string {
  return ` (latest eventId: ${entry.eventId})`;
}

function essenceScopeLabel(entry: ExternalEventEssenceEntry): string {
  if (typeof entry.prNumber === 'number') return `PR #${entry.prNumber}`;
  if (entry.repo) return entry.repo;
  return 'PR';
}

export type DigestGroupKind = 'check' | 'review' | 'pr_comment' | 'state' | 'reaction' | 'other';

export function digestGroupKind(entry: ExternalEventEssenceEntry): DigestGroupKind {
  const suffix = externalEventTopicSuffix(entry.topic);
  if (entry.eventType === 'pull_request_review_comment' || suffix === 'review_comment_polled') {
    return 'review';
  }
  if (entry.eventType === 'issue_comment' || suffix === 'comment_polled') return 'pr_comment';
  if (entry.eventType === 'check_run' || suffix === 'check_failed') return 'check';
  if (suffix === 'polled') return 'state';
  if (entry.eventType === 'pull_request') {
    return !entry.action || entry.action === 'polled' ? 'state' : 'other';
  }
  if (entry.eventType === 'reaction' || suffix === 'reaction_added') return 'reaction';
  return 'other';
}

export function digestGroupKey(entry: ExternalEventEssenceEntry, kind: DigestGroupKind): string {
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

function cancelledConclusion(conclusion: string | undefined): boolean {
  return conclusion === 'canceled' || conclusion === 'cancelled';
}

function digestStateMarkers(entry: ExternalEventEssenceEntry): string {
  return [
    entry.merged === true ? 'merged' : '',
    entry.merged === false && entry.state === 'closed' ? 'not merged' : '',
    entry.draft === true ? 'draft' : '',
  ]
    .filter((marker) => marker.length > 0)
    .join(', ');
}

function digestActionLabel(entry: ExternalEventEssenceEntry): string {
  if (!entry.action || entry.action === 'polled' || entry.action === 'created') return '';
  return ` (${entry.action})`;
}

export interface DigestRenderOptions {
  renderAllReviewBodies?: boolean;
}

export interface RenderEventBlockOptions extends DigestRenderOptions {
  count?: number;
  events?: ExternalEventEssenceEntry[];
  includeDate?: boolean;
}

export function renderEventBlock(
  entry: ExternalEventEssenceEntry,
  options: RenderEventBlockOptions = {}
): string {
  const includeDate = options.includeDate ?? false;
  const events = options.events ?? [entry];
  const latest = entry;
  const count = options.count ?? events.length;
  switch (digestGroupKind(entry)) {
    case 'check': {
      const cancelled = events.filter((entry) => cancelledConclusion(entry.conclusion)).length;
      const mostlyCancelled =
        cancelled > count / 2 ? ' (most cancelled, likely superseded by newer pushes)' : '';
      const byConclusion = new Map<string, number>();
      for (const entry of events) {
        const conclusion = entry.conclusion ?? 'unknown';
        byConclusion.set(conclusion, (byConclusion.get(conclusion) ?? 0) + 1);
      }
      const counts = [...byConclusion.entries()].sort(
        (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
      );
      const countText =
        counts.length === 1
          ? `${counts[0][0]} ×${counts[0][1]}`
          : `${count} runs (${counts.map(([conclusion, runs]) => `${conclusion} ×${runs}`).join(', ')})`;
      return (
        `- CI check "${latest.checkName ?? 'unknown check'}": ` +
        `${countText}, latest ${digestTimestamp(latest, includeDate)}${mostlyCancelled}` +
        `${digestLinkSuffix(latest)}`
      );
    }
    case 'review': {
      if (options.renderAllReviewBodies && count > 1) {
        return events
          .map((event) => {
            const location = event.path
              ? ` on ${event.path}${typeof event.line === 'number' ? `:L${event.line}` : ''}`
              : '';
            const bodyBlock = commentBodyBlock(event.body);
            return (
              `- Review comment by ${event.actor ?? 'unknown'} at ${digestTimestamp(event, includeDate)}${location}` +
              `${digestLinkSuffix(event)}${digestEventIdSuffix(event)}` +
              `${bodyBlock ? `\n${bodyBlock}` : ''}`
            );
          })
          .join('\n');
      }
      const location = latest.path
        ? ` on ${latest.path}${typeof latest.line === 'number' ? `:L${latest.line}` : ''}`
        : '';
      const bodyBlock = commentBodyBlock(latest.body);
      return (
        `- Review comment${count > 1 ? 's' : ''}${digestActionLabel(latest)}${location}: ×${count}, ` +
        `latest by ${latest.actor ?? 'unknown'} at ${digestTimestamp(latest, includeDate)}` +
        `${digestLinkSuffix(latest)}${digestEventIdSuffix(latest)}` +
        `${bodyBlock ? `\n${bodyBlock}` : ''}`
      );
    }
    case 'pr_comment': {
      const bodyBlock = commentBodyBlock(latest.body);
      return (
        `- PR comment${count > 1 ? 's' : ''}${digestActionLabel(latest)}: ×${count}, ` +
        `latest by ${latest.actor ?? 'unknown'} at ${digestTimestamp(latest, includeDate)}` +
        `${digestLinkSuffix(latest)}${digestEventIdSuffix(latest)}` +
        `${bodyBlock ? `\n${bodyBlock}` : ''}`
      );
    }
    case 'state': {
      const markers = digestStateMarkers(latest);
      return (
        `- ${essenceScopeLabel(latest)} state: ${latest.state ?? 'updated'}` +
        `${markers ? ` (${markers})` : ''} ` +
        `(latest poll ${digestTimestamp(latest, includeDate)}, ×${count} polls folded)` +
        `${digestLinkSuffix(latest)}`
      );
    }
    case 'reaction':
      return (
        `- Reactions on ${essenceScopeLabel(latest)}: ×${count}, ` +
        `latest ${latest.body ?? 'reaction'} by ${latest.actor ?? 'unknown'} at ` +
        `${digestTimestamp(latest, includeDate)}${digestLinkSuffix(latest)}`
      );
    case 'other': {
      const parts = [`${latest.topic}: ×${count} (latest ${digestTimestamp(latest, includeDate)})`];
      if (latest.action && latest.action !== 'polled') {
        parts.push(`${latest.action} by ${latest.actor ?? 'unknown'}`);
      }
      if (latest.state) {
        const markers = digestStateMarkers(latest);
        parts.push(`state: ${latest.state}${markers ? ` (${markers})` : ''}`);
      }
      if (latest.environment) parts.push(`environment: ${latest.environment}`);
      const renderThreadBody = latest.eventType === 'pull_request_review_thread';
      const snippet = renderThreadBody ? null : digestSnippet(latest.description ?? latest.body);
      if (snippet) parts.push(`"${snippet}"`);
      const structured = [latest.changedFields, latest.requiredStatusChecks]
        .filter((field): field is object => !!field)
        .map((field) => digestSnippet(JSON.stringify(field)));
      for (const field of structured) {
        if (field) parts.push(field);
      }
      const policyValues: Record<string, unknown> = {};
      for (const field of POLICY_VALUE_FIELDS) {
        if (latest[field] !== undefined) policyValues[field] = latest[field];
      }
      if (Object.keys(policyValues).length > 0) {
        const policySnippet = digestSnippet(JSON.stringify(policyValues));
        if (policySnippet) parts.push(policySnippet);
      }
      const url = latest.externalUrl ?? latest.prUrl;
      if (url) parts.push(url);
      const line = `- ${parts.join(' — ')}`;
      if (!renderThreadBody) return line;
      const bodyBlock = commentBodyBlock(latest.body);
      return bodyBlock ? `${line}\n${bodyBlock}` : line;
    }
  }
}
