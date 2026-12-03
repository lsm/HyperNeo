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
  carded(list: readonly NeoTurnEntry[]): {
    opened: ReadonlySet<string>;
    lastAt: ReadonlyMap<string, number>;
  };
  escalate(entry: NeoTurnEntry, now: number): void;
};

export const neoTurnEffects = (store: NeoAskTodoRepository, run: RunDbOp): NeoTurnEffects => ({
  lastShownAt: () => run(neoTurnLastShown, null),
  markShown: (at) => run(neoTurnMarkShown, at),
  carded: (list) => {
    const opened = new Set<string>();
    const lastAt = new Map<string, number>();
    for (const { id } of list) {
      const todo = store.getTodo(id);
      const cards = todo
        ? store
            .listQuestions(todo.askId)
            .filter((card) => card.cause === NEO_TURN_OVERDUE && card.todos.includes(id))
        : [];
      if (cards.some((card) => card.state !== 'retired')) opened.add(id);
      if (cards.length) lastAt.set(id, Math.max(...cards.map((card) => card.createdAt)));
    }
    return { opened, lastAt };
  },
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
