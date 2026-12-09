import type { NeoQuestion, NeoStatusCode, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoQuestionDraft } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { neoStatusLine } from './status-codes.ts';
import { isNeoCardWait, neoQuestionCoversTodo, neoTodoCovered } from './todo-state.ts';

export const NEO_HOLD = 'hold';
export const NEO_PAUSE = 'pause';
export const NEO_TURN_OVERDUE = 'neo_turn_overdue:';
export const neoTurnOverdueCause = (todoId: string) => `${NEO_TURN_OVERDUE}${todoId}`;
export const NEO_ASK_TURN_OVERDUE = 'neo_ask_turn_overdue:';
export const neoAskTurnOverdueCause = (askId: string) => `${NEO_ASK_TURN_OVERDUE}${askId}`;
export const NEO_AUTOMATIC_RETRIES = 2;

const REMOVE = 'Remove';
const START = 'Start';
const RESUME = 'Resume';

type Cause = typeof NEO_HOLD | typeof NEO_PAUSE;

const OPTIONS: Record<Cause, string[]> = {
  [NEO_HOLD]: [START, REMOVE],
  [NEO_PAUSE]: [RESUME, REMOVE],
};

const OPTION_CODES: Record<string, string> = {
  [REMOVE]: 'question.daemonRemove',
  [START]: 'question.daemonStart',
  [RESUME]: 'question.daemonResume',
};

const DAEMON_EN = {
  'question.held': '{steps} is on hold: {reason}. Start it, or remove it?',
  'question.paused': '{steps} is paused: {reason}. Resume it, or remove it?',
} as const;

const TEXT_CODES: Record<Cause, keyof typeof DAEMON_EN> = {
  [NEO_HOLD]: 'question.held',
  [NEO_PAUSE]: 'question.paused',
};

type Row = Pick<NeoTodo, 'id' | 'title' | 'state' | 'blockedReason'>;
type Covered = Row & Pick<NeoTodo, 'blockedBy' | 'startedAt' | 'wait'>;
type Card = Pick<
  NeoQuestion,
  'id' | 'state' | 'cause' | 'todos' | 'text' | 'answer' | 'answeredAt' | 'options'
>;

export const NEO_DAEMON_CAUSES = Object.keys(OPTIONS);

const isCause = (cause: string | null | undefined): cause is Cause => !!cause && cause in OPTIONS;

const live = (todo: Pick<NeoTodo, 'state'>) => ['todo', 'doing', 'blocked'].includes(todo.state);

const quoted = (todos: readonly Pick<Row, 'title'>[]) =>
  todos.map((todo) => `"${todo.title}"`).join(', ');

function daemonLine(cause: Cause, covered: readonly Row[], reason?: string) {
  return neoStatusLine(DAEMON_EN, [
    {
      code: TEXT_CODES[cause],
      params: {
        steps: quoted(covered),
        reason: (reason ?? covered[0]?.blockedReason ?? '').replace(/[.。\s]+$/, ''),
      },
    },
  ]);
}

const HELD: readonly string[] = [NEO_HOLD, NEO_PAUSE];

const heldReason = (cause: Cause, covered: readonly Row[], text: string) => {
  const [before, after = ''] = daemonLine(cause, covered, '\u0000').status.split('\u0000');
  return text.startsWith(before) &&
    text.endsWith(after) &&
    text.length > before.length + after.length
    ? text.slice(before.length, text.length - after.length)
    : undefined;
};

export function neoDaemonCardDraft(
  cause: Cause,
  covered: readonly Row[],
  reason?: string
): NeoQuestionDraft {
  return {
    text: daemonLine(cause, covered, reason).status,
    kind: 'choice',
    options: OPTIONS[cause],
    multiple: false,
    noLabel: null,
    yesLabel: null,
    todos: covered.map((todo) => todo.id),
    cause,
  };
}

export function neoDaemonCardCodes(
  question: Pick<NeoQuestion, 'cause' | 'text' | 'todos' | 'options'>,
  family: readonly Row[]
): { textCodes?: NeoStatusCode[]; optionCodes?: NeoStatusCode[] } {
  if (!isCause(question.cause)) return {};
  const covered = question.todos.flatMap((id) => family.filter((todo) => todo.id === id));
  const line = daemonLine(
    question.cause,
    covered,
    heldReason(question.cause, covered, question.text)
  );
  const standard = question.options?.join('\n') === OPTIONS[question.cause].join('\n');
  return {
    ...(line.status === question.text ? { textCodes: line.statusCodes } : {}),
    ...(standard
      ? {
          optionCodes: OPTIONS[question.cause].map((option) => ({
            code: OPTION_CODES[option],
            params: {},
          })),
        }
      : {}),
  };
}

const covers: Record<Cause, (todo: Covered) => boolean> = {
  [NEO_HOLD]: (todo) => todo.startedAt === null && (todo.state === 'todo' || isNeoCardWait(todo)),
  [NEO_PAUSE]: (todo) => todo.startedAt !== null && (todo.state === 'doing' || isNeoCardWait(todo)),
};

export const neoDaemonCardActionRelevant = (cause: string | null | undefined, todo: Covered) =>
  isCause(cause) && covers[cause](todo);

export function planNeoDaemonCardPrune(
  question: Pick<NeoQuestion, 'cause' | 'todos' | 'text'>,
  family: readonly Covered[]
) {
  if (!isCause(question.cause)) return null;
  const cause = question.cause;
  const kept = question.todos.flatMap((id) =>
    family.filter((todo) => todo.id === id && covers[cause](todo))
  );
  if (kept.length === question.todos.length) return null;
  return {
    kept: kept.map((todo) => todo.id),
    text: kept.length
      ? neoDaemonCardDraft(
          cause,
          kept,
          heldReason(
            cause,
            question.todos.flatMap((id) => family.filter((todo) => todo.id === id)),
            question.text
          )
        ).text
      : question.text,
    state: kept.length ? ('open' as const) : ('retired' as const),
    retiredReason: kept.length ? null : 'nothing left to decide',
  };
}

export const neoDaemonCardChoice = (card: Pick<Card, 'cause' | 'answer'>) =>
  isCause(card.cause) && OPTIONS[card.cause].includes(String([card.answer].flat()[0]));

export const neoStartRetryDue = (retries: number) => retries < NEO_AUTOMATIC_RETRIES;

export type NeoDaemonCardAction = {
  todoId: string;
  name: 'neo.todo.remove' | 'neo.todo.continue';
  input: Record<string, string>;
};

export function planNeoDaemonCardActions(
  card: Card & Pick<NeoQuestion, 'answeredBy'>,
  todos: readonly Row[]
): NeoDaemonCardAction[] {
  if (!isCause(card.cause) || card.state !== 'answered' || card.answeredAt === null) return [];
  const [picked] = [card.answer].flat();
  const covered = card.todos.flatMap((id) => todos.filter((todo) => todo.id === id && live(todo)));
  if (picked === REMOVE && card.answeredBy === 'button')
    return covered.map((todo) => ({
      todoId: todo.id,
      name: 'neo.todo.remove',
      input: { todoId: todo.id, reason: 'The human removed it on a card.' },
    }));
  if (picked !== RESUME) return [];
  return covered.map((todo) => ({
    todoId: todo.id,
    name: 'neo.todo.continue',
    input: {
      todoId: todo.id,
      message: 'The human resumed this step. Carry on where you stopped.',
    },
  }));
}

export function planNeoHoldCard(
  todo: Covered,
  cards: readonly Pick<NeoQuestion, 'state' | 'todos'>[],
  question: string
): { value: NeoQuestionDraft } | { reason: string } {
  const cause = todo.startedAt === null ? NEO_HOLD : NEO_PAUSE;
  if (!covers[cause](todo))
    return {
      reason: `not_holdable: only a todo that is waiting to start or running can be held; this one is ${todo.state}.`,
    };
  if (neoTodoCovered(todo, cards))
    return { reason: 'already_waiting: this todo already waits on an open card; answer that one.' };
  return { value: { ...neoDaemonCardDraft(cause, [todo]), text: question, todoId: todo.id } };
}

export const neoTodoHeldBy = (
  todo: Pick<NeoTodo, 'id'>,
  cards: readonly Pick<NeoQuestion, 'state' | 'cause' | 'todos'>[]
): typeof NEO_HOLD | typeof NEO_PAUSE | null => {
  const card = cards.find(
    (item) => HELD.includes(item.cause ?? '') && neoQuestionCoversTodo(item, todo)
  );
  return card?.cause === NEO_HOLD ? NEO_HOLD : card ? NEO_PAUSE : null;
};
