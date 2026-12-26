import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { SDKUserMessage } from '@hyperneo/shared/sdk';
import type { ExternalEventEssenceEntry } from '../../../daemon/src/lib/external-events/deferred-event-digest.ts';
import {
  buildExternalEventDigestMessage,
  buildSyntheticExternalEventMessage,
  orderEssencesByOccurrence,
} from '../external-events/event-digest-message.ts';
import { PENDING_DIGEST_UUID_PREFIX } from '../../../daemon/src/lib/messaging/pending-digest.ts';
import {
  type RenderPendingDigestCtx,
  TURN_END_DIGEST_MESSAGE_BYTE_CAP,
} from './render-pending-digest-types.ts';

export function orderAndDedupe(ctx: RenderPendingDigestCtx): RenderPendingDigestCtx {
  const essences = ctx.essences ?? [];
  if (essences.length === 0) {
    return { ...ctx, outcome: { action: 'skip', reason: 'no_renderable_events' } };
  }
  const byEventId = new Map<string, ExternalEventEssenceEntry>();
  for (const essence of essences) byEventId.set(essence.eventId, essence);
  const ordered = [...byEventId.keys()].sort().map((eventId) => byEventId.get(eventId)!);
  return { ...ctx, essences: ordered };
}

export function aggregateRender(ctx: RenderPendingDigestCtx): RenderPendingDigestCtx {
  return { ...ctx, digestText: buildExternalEventDigestMessage(ctx.essences ?? []) };
}

function deterministicDigestUuid(eventIds: string[]): string {
  const digest = createHash('sha256')
    .update([...eventIds].sort().join('\u0000'))
    .digest('hex');
  return `${PENDING_DIGEST_UUID_PREFIX}${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
}

function syntheticMessageText(message: SDKUserMessage): string {
  const content = message.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const textBlock = content.find((block) => (block as { type?: string }).type === 'text') as
      | { text?: unknown }
      | undefined;
    if (textBlock) return String(textBlock.text ?? '');
  }
  return '';
}

function buildFreshDigestMessage(
  sessionId: string,
  taskId: string | undefined,
  essences: ExternalEventEssenceEntry[],
  text: string
): { digestUuid: string; digestMessage: SDKUserMessage } {
  const eventIds = essences.map((essence) => essence.eventId).sort();
  const digestUuid = deterministicDigestUuid(eventIds);
  const digestMessage = {
    ...buildSyntheticExternalEventMessage(sessionId, text, digestUuid),
    externalEventIds: eventIds,
    externalEventTaskId: taskId,
  } as SDKUserMessage;
  return { digestUuid, digestMessage };
}

function replayMembershipMatches(
  essences: ExternalEventEssenceEntry[],
  replayEventIds: Set<string>
): boolean {
  const current = essences.map((essence) => essence.eventId).sort();
  const matched = [...replayEventIds].sort();
  return current.length === matched.length && current.every((id, index) => id === matched[index]);
}

export function capDigestBatch(ctx: RenderPendingDigestCtx): RenderPendingDigestCtx {
  if (
    ctx.replayable &&
    ctx.replayEventIds &&
    replayMembershipMatches(ctx.essences ?? [], ctx.replayEventIds)
  ) {
    return ctx;
  }
  const cap = ctx.deps.digestMessageByteCap ?? TURN_END_DIGEST_MESSAGE_BYTE_CAP;
  const ordered = orderEssencesByOccurrence(ctx.essences ?? []);
  const batchFits = (batch: ExternalEventEssenceEntry[]): boolean => {
    const text = buildExternalEventDigestMessage(batch);
    const { digestMessage } = buildFreshDigestMessage(
      ctx.sessionId,
      ctx.target?.taskId,
      batch,
      text
    );
    return Buffer.byteLength(JSON.stringify(digestMessage), 'utf8') <= cap;
  };
  if (ordered.length <= 1 || batchFits(ordered)) return ctx;
  let size = 1;
  for (let candidate = ordered.length - 1; candidate >= 2; candidate--) {
    if (batchFits(ordered.slice(0, candidate))) {
      size = candidate;
      break;
    }
  }
  return { ...ctx, essences: ordered.slice(0, size) };
}

export function buildMessage(ctx: RenderPendingDigestCtx): RenderPendingDigestCtx {
  if (ctx.replayable && ctx.replayDigestMessage && ctx.replayEventIds) {
    if (replayMembershipMatches(ctx.essences ?? [], ctx.replayEventIds)) {
      return {
        ...ctx,
        digestUuid: String(ctx.replayDigestMessage.uuid),
        digestMessage: ctx.replayDigestMessage,
        digestText: syntheticMessageText(ctx.replayDigestMessage),
      };
    }
  }
  const { digestUuid, digestMessage } = buildFreshDigestMessage(
    ctx.sessionId,
    ctx.target?.taskId,
    ctx.essences ?? [],
    ctx.digestText ?? ''
  );
  return { ...ctx, digestUuid, digestMessage };
}
