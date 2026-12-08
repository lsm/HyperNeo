import superpipe, { type PipelineAPI } from 'superpipe';
import { gatewayFor } from '../../../storage/db-gateway/db-gateway.ts';
import { neoWakeQueueWrite } from '../../../storage/repositories/neo-wake-queue-repository.ts';
import type { Database } from '../../../storage/sqlite-compat.ts';
import { sessionEventSubmission } from '../../external-events/session-event-delivery.ts';
import { createMailboxEntry } from '../../mailbox/entry.ts';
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
};
export type NeoAttentionOutcome = Omit<Message, 'latestOnly' | 'repeats'> | { dropped: string };

export const neoAttentionDelivery = (
  db: Database,
  session: () => string | null,
  requestRound?: () => Promise<void> | undefined
) => ({
  hold: async ({ uuid, text, told, latestOnly, repeats }: Message, event: NeoAttentionEvent) => {
    const sessionId = session();
    if (!sessionId) return false;
    const { key, fingerprint, entryArgs } = sessionEventSubmission({
      sessionId: event.legacyDelivery?.sessionId ?? sessionId,
      messageUuid: uuid,
      text,
      mode: 'immediate',
    });
    const inserted = await gatewayFor(db).call(
      neoWakeQueueWrite,
      'holdOnce',
      createMailboxEntry({
        ...entryArgs,
        to: { kind: 'session', sessionId },
        origin: 'neo.attention',
      }),
      `${event.kind}:${event.subject.id}`,
      {
        level: told,
        kind: event.kind,
        subject: event.subject,
        since: event.reportedAt ?? event.since,
        cardWaitProgress: event.facts.cardWaitProgress === true,
        latestOnly,
        ...(repeats && { repeats }),
      },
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
  hold(message: Message, event: NeoAttentionEvent): Promise<boolean>;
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
        if (!(await deps.hold(message, event))) return { dropped: 'no_session' };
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
