import type { RunDbOp } from '../../../storage/db-gateway/db-op.ts';
import type { NeoAskTodoRepository } from '../../../storage/repositories/neo-ask-todo-repository.ts';
import { neoTurnTold } from '../../../storage/repositories/neo-turn-list-worker.ts';
import { neoAskTurnOverdueCause, neoTurnOverdueCause } from '../daemon-cards.ts';
import { neoDerivedId } from '../derived-id.ts';
import { openHumanCard } from '../human-card.ts';
import type { NeoStepRow } from './sweep.ts';
import {
  NEO_TURN_REASONS,
  type NeoTurnEntry,
  type NeoTurnTold,
  neoTurnTimes,
  planNeoTurnEscalation,
} from './turn-list.ts';

export type NeoTurnCards = {
  opened: boolean;
  open: readonly string[];
  raised: ReadonlySet<string>;
};
export type NeoTurnChat = {
  posted(publicationId: string): boolean;
  post(publicationId: string, cardId: string, text: string): Promise<boolean>;
};
export type NeoTurnEffects = {
  told(): Promise<(NeoTurnTold & { toldAt: number })[]>;
  cards(list: readonly NeoTurnEntry[]): ReadonlyMap<string, NeoTurnCards>;
  escalate(entry: NeoTurnEntry, now: number, toldAt?: number): void;
  raise(entry: NeoTurnEntry, cardId: string): Promise<boolean>;
};

export function planNeoStuckCards(
  due: readonly NeoTurnEntry[],
  cards: ReadonlyMap<string, NeoTurnCards>
) {
  const raise: { entry: NeoTurnEntry; cardId: string }[] = [];
  const open: NeoTurnEntry[] = [];
  const claimed = new Set<string>();
  for (const entry of due) {
    const found = cards.get(entry.id);
    if (!found || found.opened) continue;
    const cardId = found.open.find((id) => !found.raised.has(id) && !claimed.has(id));
    if (cardId) {
      claimed.add(cardId);
      raise.push({ entry, cardId });
    } else if (!found.open.length) open.push(entry);
  }
  return { raise, open };
}

export function planNeoTurnCards(
  entries: readonly NeoTurnEntry[],
  steps: readonly NeoStepRow[],
  history: readonly NeoTurnTold[],
  now: number
) {
  const updates = new Map(steps.map(({ todo }) => [todo.id, todo.updatedAt]));
  return planNeoTurnEscalation(
    entries.map((entry) => ({
      ...entry,
      woken: neoTurnTimes(entry, history),
      since: Math.max(entry.since, updates.get(entry.id) ?? 0),
    })),
    new Set(),
    now
  );
}

type WorkEntry = Exclude<NeoTurnEntry, { reason: 'message_unanswered' }>;
const messageCardId = ({ sessionId, id }: { sessionId: string; id: string }) =>
  neoDerivedId(`neo-message-turn-overdue:${sessionId}:${id}`);
const raisedId = (cardId: string) => neoDerivedId(`neo-card-raised:${cardId}`);
const turnCard = (store: NeoAskTodoRepository, entry: WorkEntry) =>
  'askId' in entry
    ? { askId: entry.askId, cause: neoAskTurnOverdueCause(entry.askId) }
    : { askId: store.getTodo(entry.id)?.askId, cause: neoTurnOverdueCause(entry.id) };

const noCards = { open: [], raised: new Set<string>() };

export const neoTurnEffects = (
  store: NeoAskTodoRepository,
  run: RunDbOp,
  chat: NeoTurnChat
): NeoTurnEffects => ({
  told: () => run(neoTurnTold, null),
  cards: (list) =>
    new Map(
      list.map((entry): [string, NeoTurnCards] => {
        if (entry.reason === 'message_unanswered')
          return [entry.id, { ...noCards, opened: !!store.getQuestion(messageCardId(entry)) }];
        const { askId, cause } = turnCard(store, entry);
        if (!askId) return [entry.id, { ...noCards, opened: true }];
        const cards = store.listQuestions(askId);
        const open = cards
          .filter((card) => card.state === 'open' && !card.heldAt)
          .map((card) => card.id);
        return [
          entry.id,
          {
            opened: cards.some(
              (card) =>
                card.cause === cause && (!('askId' in entry) || card.createdAt >= entry.since)
            ),
            open,
            raised: new Set(open.filter((id) => chat.posted(raisedId(id)))),
          },
        ];
      })
    ),
  raise: (entry, cardId) =>
    chat.post(
      raisedId(cardId),
      cardId,
      `Neo has not moved "${entry.title}" for a day: ${NEO_TURN_REASONS[entry.reason]}. This card is still waiting on you.`
    ),
  escalate: (entry, now, toldAt) => {
    const lastTold =
      toldAt === undefined ? '' : ` Neo was last told at ${new Date(toldAt).toISOString()}.`;
    if (entry.reason === 'message_unanswered') {
      openHumanCard(
        store,
        messageCardId(entry),
        { sessionId: entry.sessionId },
        {
          text: `Neo acknowledged "${entry.title}" but has not followed up for a day. Should Neo still follow up?${lastTold}`,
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
        text: `Neo has not moved "${entry.title}" for a day: ${NEO_TURN_REASONS[entry.reason]}. What should happen to it?${lastTold}`,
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
