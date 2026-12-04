import type { RunDbOp } from '../../../storage/db-gateway/db-op.ts';
import type { NeoAskTodoRepository } from '../../../storage/repositories/neo-ask-todo-repository.ts';
import {
  neoTurnLastShown,
  neoTurnMarkShown,
} from '../../../storage/repositories/neo-turn-list-worker.ts';
import { neoAskTurnOverdueCause, neoTurnOverdueCause } from '../daemon-cards.ts';
import { openHumanCard } from '../human-card.ts';
import { NEO_TURN_REASONS, type NeoTurnEntry } from './turn-list.ts';

export type NeoTurnEffects = {
  lastShownAt(): Promise<number | null>;
  markShown(at: number): Promise<void>;
  opened(list: readonly NeoTurnEntry[]): ReadonlySet<string>;
  escalate(entry: NeoTurnEntry, now: number): void;
};

const turnCard = (store: NeoAskTodoRepository, entry: NeoTurnEntry) =>
  'askId' in entry
    ? { askId: entry.askId, cause: neoAskTurnOverdueCause(entry.askId) }
    : { askId: store.getTodo(entry.id)?.askId, cause: neoTurnOverdueCause(entry.id) };

export const neoTurnEffects = (store: NeoAskTodoRepository, run: RunDbOp): NeoTurnEffects => ({
  lastShownAt: () => run(neoTurnLastShown, null),
  markShown: (at) => run(neoTurnMarkShown, at),
  opened: (list) =>
    new Set(
      list.flatMap((entry) => {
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
