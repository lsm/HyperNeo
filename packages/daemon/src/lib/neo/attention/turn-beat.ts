import type { RunDbOp } from '../../../storage/db-gateway/db-op.ts';
import type { NeoAskTodoRepository } from '../../../storage/repositories/neo-ask-todo-repository.ts';
import {
  neoTurnLastShown,
  neoTurnMarkShown,
} from '../../../storage/repositories/neo-turn-list-worker.ts';
import { NEO_TURN_OVERDUE } from '../daemon-cards.ts';
import { openHumanCard } from '../human-card.ts';
import { NEO_TURN_REASONS, type NeoTurnEntry } from './turn-list.ts';

export type NeoTurnEffects = {
  lastShownAt(): Promise<number | null>;
  markShown(at: number): Promise<void>;
  opened(list: readonly NeoTurnEntry[]): ReadonlySet<string>;
  escalate(entry: NeoTurnEntry, now: number): void;
};

export const neoTurnEffects = (store: NeoAskTodoRepository, run: RunDbOp): NeoTurnEffects => ({
  lastShownAt: () => run(neoTurnLastShown, null),
  markShown: (at) => run(neoTurnMarkShown, at),
  opened: (list) =>
    new Set(
      list.flatMap(({ id }) => {
        const todo = store.getTodo(id);
        return todo &&
          store
            .listQuestions(todo.askId)
            .some(
              (card) =>
                card.cause === NEO_TURN_OVERDUE &&
                card.todos.includes(id) &&
                todo.updatedAt <= card.createdAt
            )
          ? [id]
          : [];
      })
    ),
  escalate: (entry, now) => {
    const todo = store.getTodo(entry.id);
    if (!todo) return;
    openHumanCard(
      store,
      crypto.randomUUID(),
      todo.askId,
      {
        text: `Neo has not moved "${entry.title}" (${entry.id}) for a day: ${NEO_TURN_REASONS[entry.reason]}. What should happen to it?`,
        kind: 'reply',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todos: [entry.id],
        todoId: entry.id,
        cause: NEO_TURN_OVERDUE,
      },
      now
    );
  },
});
