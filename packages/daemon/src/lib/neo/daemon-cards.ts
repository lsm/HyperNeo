import type { NeoQuestion, NeoStatusCode, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoQuestionDraft } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { neoStatusLine } from './status-codes.ts';
import { isNeoCardWait, neoQuestionCoversTodo, neoTodoCovered } from './todo-state.ts';

export const NEO_WORKER_BLOCKER = 'worker_blocker';
export const NEO_RETRIES_EXHAUSTED = 'retries_exhausted';
export const NEO_CHECK_OVERDUE = 'check_overdue';
export const NEO_HUMAN_STEP = 'human_step';
export const NEO_HOLD = 'hold';
export const NEO_PAUSE = 'pause';
export const NEO_TURN_OVERDUE = 'neo_turn_overdue:';
export const neoTurnOverdueCause = (todoId: string) => `${NEO_TURN_OVERDUE}${todoId}`;
export const NEO_ASK_TURN_OVERDUE = 'neo_ask_turn_overdue:';
export const neoAskTurnOverdueCause = (askId: string) => `${NEO_ASK_TURN_OVERDUE}${askId}`;
export const NEO_AUTOMATIC_RETRIES = 2;
export const NEO_CHECK_DEADLINE_MS = 24 * 60 * 60 * 1000;

const MARK_DONE = 'Mark done';
const REMOVE = 'Remove';
const RETRY = 'Retry';
const KEEP_WAITING = 'Keep waiting';
const START = 'Start';
const RESUME = 'Resume';

type Cause =
  | typeof NEO_WORKER_BLOCKER
  | typeof NEO_RETRIES_EXHAUSTED
  | typeof NEO_CHECK_OVERDUE
  | typeof NEO_HUMAN_STEP
  | typeof NEO_HOLD
  | typeof NEO_PAUSE;

const OPTIONS: Record<Cause, string[]> = {
  [NEO_WORKER_BLOCKER]: [MARK_DONE, REMOVE],
  [NEO_RETRIES_EXHAUSTED]: [RETRY, MARK_DONE, REMOVE],
  [NEO_CHECK_OVERDUE]: [KEEP_WAITING, MARK_DONE, REMOVE],
  [NEO_HUMAN_STEP]: [MARK_DONE, REMOVE],
  [NEO_HOLD]: [START, REMOVE],
  [NEO_PAUSE]: [RESUME, REMOVE],
};

const OPTION_CODES: Record<string, string> = {
  [MARK_DONE]: 'question.daemonMarkDone',
  [REMOVE]: 'question.daemonRemove',
  [RETRY]: 'question.daemonRetry',
  [KEEP_WAITING]: 'question.daemonKeepWaiting',
  [START]: 'question.daemonStart',
  [RESUME]: 'question.daemonResume',
};

const DAEMON_EN = {
  'question.workerBlocker':
    '{steps} is blocked: {reason}. Reply to its worker, mark it done, or remove it?',
  'question.retriesExhausted':
    '{steps} could not start after {retries} automatic retries: {reason}. Retry, mark done, or remove?',
  'question.checkOverdue':
    "{steps} has waited {hours} hours and its check hasn't passed. Keep waiting, mark it done, or remove it?",
  'question.humanStep': '{steps} is yours to do now. Do it, then mark it done, or remove it?',
  'question.held': '{steps} is on hold: {reason}. Start it, or remove it?',
  'question.paused': '{steps} is paused: {reason}. Resume it, or remove it?',
} as const;

const TEXT_CODES: Record<Cause, keyof typeof DAEMON_EN> = {
  [NEO_WORKER_BLOCKER]: 'question.workerBlocker',
  [NEO_RETRIES_EXHAUSTED]: 'question.retriesExhausted',
  [NEO_CHECK_OVERDUE]: 'question.checkOverdue',
  [NEO_HUMAN_STEP]: 'question.humanStep',
  [NEO_HOLD]: 'question.held',
  [NEO_PAUSE]: 'question.paused',
};

type Row = Pick<NeoTodo, 'id' | 'title' | 'state' | 'blockedReason' | 'updatedAt'>;
type Covered = Row &
  Pick<NeoTodo, 'blockedBy' | 'check' | 'startedAt' | 'wait'> &
  Partial<Pick<NeoTodo, 'instruction' | 'dependsOn'>>;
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
        retries: String(NEO_AUTOMATIC_RETRIES),
        hours: String(NEO_CHECK_DEADLINE_MS / 3_600_000),
      },
    },
  ]);
}

const HELD: readonly string[] = [NEO_HOLD, NEO_PAUSE];

const heldReason = (cause: Cause, covered: readonly Row[], text: string) => {
  if (!HELD.includes(cause)) return undefined;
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

const humanStep = (todo: Covered, family: readonly Covered[]) =>
  !!todo.check &&
  !todo.instruction?.trim() &&
  (todo.dependsOn ?? []).every((id) =>
    family.some((item) => item.id === id && item.state === 'done')
  );

const covers: Record<Cause, (todo: Covered, family: readonly Covered[]) => boolean> = {
  [NEO_WORKER_BLOCKER]: isNeoCardWait,
  [NEO_RETRIES_EXHAUSTED]: (todo) => todo.state === 'blocked' && todo.blockedBy === 'failure',
  [NEO_CHECK_OVERDUE]: (todo) => !!todo.check && (todo.state === 'todo' || isNeoCardWait(todo)),
  [NEO_HUMAN_STEP]: (todo, family) =>
    humanStep(todo, family) && (todo.state === 'todo' || isNeoCardWait(todo)),
  [NEO_HOLD]: (todo) => todo.startedAt === null && (todo.state === 'todo' || isNeoCardWait(todo)),
  [NEO_PAUSE]: (todo) => todo.startedAt !== null && (todo.state === 'doing' || isNeoCardWait(todo)),
};

export const neoDaemonCardActionRelevant = (
  cause: string | null | undefined,
  todo: Covered,
  family: readonly Covered[]
) => isCause(cause) && (cause === NEO_WORKER_BLOCKER ? live(todo) : covers[cause](todo, family));

export function planNeoDaemonCardPrune(
  question: Pick<NeoQuestion, 'cause' | 'todos' | 'text'>,
  family: readonly Covered[]
) {
  if (!isCause(question.cause)) return null;
  const cause = question.cause;
  const kept = question.todos.flatMap((id) =>
    family.filter((todo) => todo.id === id && covers[cause](todo, family))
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
  name: 'neo.todo.done' | 'neo.todo.remove' | 'neo.todo.continue';
  input: Record<string, string>;
};

export function planNeoDaemonCardActions(
  card: Card & Pick<NeoQuestion, 'answeredBy'>,
  todos: readonly Row[]
): NeoDaemonCardAction[] {
  if (!isCause(card.cause) || card.state !== 'answered' || card.answeredAt === null) return [];
  const [picked] = [card.answer].flat();
  const covered = card.todos.flatMap((id) => todos.filter((todo) => todo.id === id && live(todo)));
  if (picked === MARK_DONE)
    return covered.map((todo) => ({
      todoId: todo.id,
      name: 'neo.todo.done',
      input: { todoId: todo.id, reason: 'The human marked it done on a card.' },
    }));
  if (picked === REMOVE && card.answeredBy === 'button')
    return covered.map((todo) => ({
      todoId: todo.id,
      name: 'neo.todo.remove',
      input: { todoId: todo.id, reason: 'The human removed it on a card.' },
    }));
  if (picked === RESUME)
    return covered.map((todo) => ({
      todoId: todo.id,
      name: 'neo.todo.continue',
      input: {
        todoId: todo.id,
        message: 'The human resumed this step. Carry on where you stopped.',
      },
    }));
  if (picked !== RETRY) return [];
  const answeredAt = card.answeredAt;
  return covered
    .filter((todo) => todo.updatedAt <= answeredAt && todo.state === 'blocked')
    .map((todo) => ({ todoId: todo.id, name: 'neo.todo.continue', input: { todoId: todo.id } }));
}

export function planNeoHoldCard(
  todo: Covered,
  cards: readonly Pick<NeoQuestion, 'state' | 'todos'>[],
  question: string
): { value: NeoQuestionDraft } | { reason: string } {
  const cause = todo.startedAt === null ? NEO_HOLD : NEO_PAUSE;
  if (!covers[cause](todo, [todo]))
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
