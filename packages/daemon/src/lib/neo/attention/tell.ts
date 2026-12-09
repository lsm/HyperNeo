import type { ImageContent } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { gatewayFor } from '../../../storage/db-gateway/db-gateway.ts';
import {
  findWorkerReportReceipt,
  type NeoNoteProducerReceipt,
  NeoWakeQueueRepository,
  neoWakeQueueWrite,
} from '../../../storage/repositories/neo-wake-queue-repository.ts';
import type { JobQueueRepository } from '../../../storage/repositories/job-queue-repository.ts';
import type { Database } from '../../../storage/sqlite-compat.ts';
import { sessionEventSubmission } from '../../external-events/session-event-delivery.ts';
import { createMailboxEntry, type MailboxMessage } from '../../mailbox/entry.ts';
import { wrapSessionContent } from '../../messaging/session-envelope.ts';
import { neoDerivedId } from '../derived-id.ts';
import {
  decideNeoAttention,
  NEO_ATTENTION_KINDS,
  type NeoAttentionEvent,
  type NeoAttentionKind,
  type NeoAttentionKnown,
  type NeoAttentionLevel,
  neoAttentionUuid,
  renderNeoAttention,
} from './decide.ts';

type Message = {
  told: NeoAttentionLevel;
  step: number;
  uuid: string;
  text: string;
  latestOnly: boolean;
  repeats: boolean;
};
export type NeoAttentionOutcome = Omit<Message, 'latestOnly' | 'repeats'> | { dropped: string };

export type AttendSessionAttention = (
  sessionId: string,
  event: NeoAttentionEvent
) => Promise<boolean | 'target_gone'>;

function heldAttention(
  event: NeoAttentionEvent,
  level: NeoAttentionLevel,
  latestOnly: boolean,
  repeats: boolean
) {
  return {
    level,
    kind: event.kind,
    subject: event.subject,
    since: event.reportedAt ?? event.since,
    cardWaitProgress: event.facts.cardWaitProgress === true,
    latestOnly,
    ...(repeats && { repeats }),
  };
}

export function holdNeoWorkerReport(
  jobs: JobQueueRepository,
  event: NeoAttentionEvent,
  input: {
    sessionId: string;
    origin: string;
    sender: string;
    ask?: string;
    incident: string;
    keepConsumed: boolean;
    media: ImageContent[];
    files: NonNullable<NeoNoteProducerReceipt['workerReport']>['files'];
  }
) {
  const { key, receipt } = findWorkerReportReceipt(
    jobs,
    input.sessionId,
    input.incident,
    input.keepConsumed,
    event.since
  );
  if (receipt) return { receipt, urgent: false };
  const known = { covered: false, latestReportAt: null };
  const decision = decideNeoAttention(event, known, event.since, NEO_ATTENTION_KINDS);
  if ('reason' in decision) throw new Error(decision.reason);
  const { level } = decision.value;
  const text = renderNeoAttention(event, NEO_ATTENTION_KINDS);
  const messageId = neoDerivedId(key);
  const content = wrapSessionContent(
    input.media.length ? [{ type: 'text', text: text || 'Worker report' }, ...input.media] : text,
    { sessionId: input.sender, name: null, ask: input.ask }
  ) as MailboxMessage['message']['content'];
  const entry = createMailboxEntry({
    to: { kind: 'session', sessionId: input.sessionId },
    origin: input.origin,
    messageUuid: messageId,
    message: { type: 'user', parent_tool_use_id: null, inputKind: 'task', message: { content } },
  });
  const workerReport = input.files?.length ? { files: input.files } : {};
  const inserted = new NeoWakeQueueRepository(jobs.db).holdOnce(
    entry,
    `${event.kind}:${event.subject.id}`,
    heldAttention(event, level, false, false),
    { key, fingerprint: key, workerReport }
  );
  if (!inserted) throw new Error('Worker report could not be held');
  return {
    receipt: { kind: 'accepted' as const, mailboxId: entry.id, messageId, ...workerReport },
    urgent: level === 1,
  };
}

export const neoAttentionDelivery = (
  db: Database,
  session: () => string | null,
  requestRound?: () => Promise<void> | undefined
) => ({
  hold: async (
    { uuid, text, told, latestOnly, repeats }: Message,
    event: NeoAttentionEvent
  ): Promise<boolean | 'target_gone'> => {
    const sessionId = session();
    if (!sessionId) return false;
    if (event.targetSessionId && event.targetSessionId !== sessionId) return 'target_gone';
    const { key, fingerprint, entryArgs } = sessionEventSubmission({
      sessionId: event.legacyDelivery?.sessionId ?? sessionId,
      messageUuid: uuid,
      text,
      mode: 'immediate',
    });
    const entry = createMailboxEntry({
      ...entryArgs,
      to: { kind: 'session', sessionId },
      origin: 'neo.attention',
    });
    const subject = `${event.kind}:${event.subject.id}`;
    const attention = heldAttention(event, told, latestOnly, repeats);
    const gateway = gatewayFor(db);
    if (event.scheduledWake) {
      if (event.legacyDelivery?.sessionId !== sessionId) return 'target_gone';
      const result = await gateway.call(
        neoWakeQueueWrite,
        'holdScheduled',
        entry,
        subject,
        attention,
        event.scheduledWake
      );
      if (result === 'target_gone') return result;
      if (result === 'held') await requestRound?.();
      return true;
    }
    const inserted = await gateway.call(
      neoWakeQueueWrite,
      'holdOnce',
      entry,
      subject,
      attention,
      { key, fingerprint },
      event.legacyDelivery?.sessionId
    );
    if (told === 1 && inserted) await requestRound?.();
    return true;
  },
});

export function createNeoAttention(deps: {
  kinds(): readonly NeoAttentionKind[];
  read(event: NeoAttentionEvent): NeoAttentionKnown | Promise<NeoAttentionKnown>;
  hold(message: Message, event: NeoAttentionEvent): Promise<boolean | 'target_gone'>;
  dropped(event: NeoAttentionEvent, reason: string): void;
}) {
  return (superpipe({})('neo.attention.tell') as PipelineAPI)
    .input(['event', 'now'])
    .pipe(deps.read, 'event', 'known')
    .pipe(
      (event: NeoAttentionEvent, known: NeoAttentionKnown, now: number) => {
        const decision = decideNeoAttention(event, known, now, deps.kinds());
        if ('value' in decision) return decision;
        deps.dropped(event, decision.reason);
        return { reason: { dropped: decision.reason } };
      },
      ['event', 'known', 'now'],
      'result:outcome'
    )
    .pipe(
      (event: NeoAttentionEvent, decided: { level: NeoAttentionLevel; step: number }): Message => {
        const kinds = deps.kinds();
        const text = renderNeoAttention(event, kinds);
        const uuid = neoAttentionUuid(event, decided.step, text);
        const kind = kinds.find(({ id }) => id === event.kind);
        const latestOnly = kind?.latestOnly?.(event) ?? false;
        const repeats = decided.level === 3 && !!kind?.ladder?.length;
        return { told: decided.level, step: decided.step, uuid, text, latestOnly, repeats };
      },
      ['event', 'outcome'],
      'message'
    )
    .pipe(
      async (event: NeoAttentionEvent, message: Message): Promise<NeoAttentionOutcome> => {
        const held = await deps.hold(message, event);
        if (held !== true) return { dropped: held || 'no_session' };
        deps
          .kinds()
          .find((kind) => kind.id === event.kind)
          ?.sent?.(event);
        const { told, step, uuid, text } = message;
        return { told, step, uuid, text };
      },
      ['event', 'message'],
      'outcome'
    )
    .endAsync('outcome') as (event: NeoAttentionEvent, now: number) => Promise<NeoAttentionOutcome>;
}
