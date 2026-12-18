import superpipe, { type PipelineAPI } from 'superpipe';
import { gatewayFor } from '../../../storage/db-gateway/db-gateway.ts';
import { neoWakeQueueWrite } from '../../../storage/repositories/neo-wake-queue-repository.ts';
import type { Database } from '../../../storage/sqlite-compat.ts';
import { sessionEventSubmission } from '../../external-events/session-event-delivery.ts';
import { createMailboxEntry } from '../../mailbox/entry.ts';
import { heldAttention } from './hold-report.ts';
import {
  decideNeoAttention,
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
  chore: boolean;
};
export type NeoAttentionOutcome =
  | Omit<Message, 'latestOnly' | 'repeats' | 'chore'>
  | { dropped: string };

export type AttendSessionAttention = (
  sessionId: string,
  event: NeoAttentionEvent
) => Promise<boolean | 'target_gone'>;

export const neoAttentionDelivery = (
  db: Database,
  session: () => string | null | Promise<string | null>,
  requestRound?: (kind: 'p1' | 'chore') => Promise<void> | undefined
) => ({
  hold: async (
    { uuid, text, told, latestOnly, repeats, chore }: Message,
    event: NeoAttentionEvent
  ): Promise<boolean | 'target_gone'> => {
    const sessionId = await session();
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
      if (result === 'held') await requestRound?.('p1');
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
    if (told === 1 && inserted) await requestRound?.('p1');
    else if (chore && inserted) void requestRound?.('chore');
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
        const chore = !!kind?.chore;
        return { told: decided.level, step: decided.step, uuid, text, latestOnly, repeats, chore };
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
