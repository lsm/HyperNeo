import type { RunDbOp } from '../../../storage/db-gateway/db-op.ts';
import type { NeoAskTodoRepository } from '../../../storage/repositories/neo-ask-todo-repository.ts';
import {
  neoTurnLastShown,
  neoTurnMarkTold,
  neoTurnTold,
} from '../../../storage/repositories/neo-turn-list-worker.ts';
import { neoAskTurnOverdueCause, neoTurnOverdueCause } from '../daemon-cards.ts';
import { neoDerivedId } from '../derived-id.ts';
import { openHumanCard } from '../human-card.ts';
import { NEO_TURN_REASONS, type NeoTurnEntry, type NeoTurnTold } from './turn-list.ts';

export type NeoTurnEffects = {
  lastShownAt(): Promise<number | null>;
  told(): Promise<NeoTurnTold[]>;
  markTold(at: number, told: readonly NeoTurnTold[]): Promise<void>;
  opened(list: readonly NeoTurnEntry[]): ReadonlySet<string>;
  escalate(entry: NeoTurnEntry, now: number): void;
};

type WorkEntry = Exclude<NeoTurnEntry, { reason: 'message_unanswered' }>;
const messageCardId = ({ sessionId, id }: { sessionId: string; id: string }) =>
  neoDerivedId(`neo-message-turn-overdue:${sessionId}:${id}`);
const turnCard = (store: NeoAskTodoRepository, entry: WorkEntry) =>
  'askId' in entry
    ? { askId: entry.askId, cause: neoAskTurnOverdueCause(entry.askId) }
    : { askId: store.getTodo(entry.id)?.askId, cause: neoTurnOverdueCause(entry.id) };

export const neoTurnEffects = (store: NeoAskTodoRepository, run: RunDbOp): NeoTurnEffects => ({
  lastShownAt: () => run(neoTurnLastShown, null),
  told: () => run(neoTurnTold, null),
  markTold: (at, told) => run(neoTurnMarkTold, { at, told }),
  opened: (list) =>
    new Set(
      list.flatMap((entry) => {
        if (entry.reason === 'message_unanswered')
          return store.getQuestion(messageCardId(entry)) ? [entry.id] : [];
        const { askId, cause } = turnCard(store, entry);
        return askId &&
          store
            .listQuestions(askId)
            .some(
              (card) =>
                card.cause === cause && (!('askId' in entry) || card.createdAt >= entry.since)
            )
          ? [entry.id]
          : [];
      })
    ),
  escalate: (entry, now) => {
    if (entry.reason === 'message_unanswered') {
      openHumanCard(
        store,
        messageCardId(entry),
        { sessionId: entry.sessionId },
        {
          text: `Neo acknowledged "${entry.title}" but has not followed up for a day. Should Neo still follow up?`,
          kind: 'reply',
          options: null,
          multiple: false,
          noLabel: null,
          yesLabel: null,
          replyTo: [entry.id],
        },
        now
      );
      return;
    }
    const { askId, cause } = turnCard(store, entry);
    if (!askId) return;
    openHumanCard(
      store,
      crypto.randomUUID(),
      askId,
      {
        text: `Neo has not moved "${entry.title}" for a day: ${NEO_TURN_REASONS[entry.reason]}. What should happen to it?`,
        kind: 'reply',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todos: [],
        cause,
      },
      now
    );
  },
});
