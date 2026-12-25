import type { NeoQuestionSource, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { RunDbOp } from '../../../storage/db-gateway/db-op.ts';
import type { NeoAskTodoRepository } from '../../../storage/repositories/neo-ask-todo-repository.ts';
import type { NeoTodoSessionRepository } from '../../../storage/repositories/neo-todo-session-repository.ts';
import { neoTurnTold } from '../../../storage/repositories/neo-turn-list-worker.ts';
import {
  NEO_ASK_TURN_OVERDUE,
  NEO_MESSAGE_TURN_OVERDUE,
  NEO_TURN_OVERDUE,
  neoOverdueId,
} from '../daemon-cards.ts';
import { neoDerivedId } from '../derived-id.ts';
import { openDaemonCard } from '../daemon-card-write.ts';
import type { NeoStatusLine } from '../status-codes.ts';
import { parseNeoWorkerBlocker } from '../worker-blocker.ts';
import { neoOverdueCard, neoOverdueRaise } from './overdue-card.ts';
import type { NeoStepRow } from './sweep.ts';
import {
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
  post(publicationId: string, cardId: string, line: NeoStatusLine): Promise<boolean>;
};
export type NeoTurnEffects = {
  told(): Promise<(NeoTurnTold & { toldAt: number })[]>;
  cards(list: readonly NeoTurnEntry[]): ReadonlyMap<string, NeoTurnCards>;
  escalate(entry: NeoTurnEntry, now: number): void | Promise<void>;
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
    ? { askId: entry.askId, kind: NEO_ASK_TURN_OVERDUE, id: entry.askId }
    : { askId: store.getTodo(entry.id)?.askId, kind: NEO_TURN_OVERDUE, id: entry.id };

type TurnSessions = Pick<NeoTodoSessionRepository, 'readNudge' | 'readFollowAnchor'>;

function blockerStillStands(sessions: TurnSessions, todoId: string): boolean {
  const blocker = sessions.readNudge(todoId)?.blockerReport;
  return blocker?.triagedAt !== undefined && blocker.at >= (sessions.readFollowAnchor(todoId) ?? 0);
}

function stepCard(
  entry: WorkEntry,
  todo: Pick<NeoTodo, 'report' | 'blockedReason'> | null,
  sessions: TurnSessions
) {
  const { id, title, reason } = entry;
  if (reason === 'environment')
    return neoOverdueCard(NEO_TURN_OVERDUE, id, entry, todo?.blockedReason);
  const blocker =
    (reason === 'idle_worker' || reason === 'worker') && blockerStillStands(sessions, id)
      ? parseNeoWorkerBlocker(todo?.report ?? '')
      : null;
  return blocker?.kind === 'needs-human'
    ? neoOverdueCard(NEO_TURN_OVERDUE, id, { title, reason: 'needs_you' }, blocker.reason)
    : neoOverdueCard(NEO_TURN_OVERDUE, id, entry, entry.detail);
}

const noCards = { open: [], raised: new Set<string>() };

export const neoTurnEffects = (
  store: NeoAskTodoRepository,
  run: RunDbOp,
  chat: NeoTurnChat,
  sessions: TurnSessions,
  waitingSource: (todoId: string) => Promise<NeoQuestionSource | null> | null = () => null
): NeoTurnEffects => ({
  told: () => run(neoTurnTold, null),
  cards: (list) =>
    new Map(
      list.map((entry): [string, NeoTurnCards] => {
        if (entry.reason === 'message_unanswered')
          return [entry.id, { ...noCards, opened: !!store.getQuestion(messageCardId(entry)) }];
        const { askId, kind, id } = turnCard(store, entry);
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
                neoOverdueId(card, kind) === id &&
                (!('askId' in entry) || card.createdAt >= entry.since)
            ),
            open,
            raised: new Set(open.filter((id) => chat.posted(raisedId(id)))),
          },
        ];
      })
    ),
  raise: (entry, cardId) => chat.post(raisedId(cardId), cardId, neoOverdueRaise(entry)),
  escalate: (entry, now) => {
    if (entry.reason === 'message_unanswered') {
      openDaemonCard(
        store,
        messageCardId(entry),
        { sessionId: entry.sessionId },
        { ...neoOverdueCard(NEO_MESSAGE_TURN_OVERDUE, entry.id, entry), replyTo: [entry.id] },
        now
      );
      return;
    }
    const { askId, kind, id } = turnCard(store, entry);
    if (!askId) return;
    const open = (sourceSession: NeoQuestionSource | null) => {
      const draft =
        kind === NEO_TURN_OVERDUE
          ? stepCard(entry, store.getTodo(id), sessions)
          : neoOverdueCard(kind, id, entry);
      openDaemonCard(
        store,
        crypto.randomUUID(),
        askId,
        { ...draft, ...(sourceSession && { sourceSession }) },
        now
      );
    };
    const waiting = kind === NEO_TURN_OVERDUE ? waitingSource(id) : null;
    return waiting ? waiting.then(open) : open(null);
  },
});
