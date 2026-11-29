import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoTodoPatch } from '../../storage/repositories/neo-ask-todo-repository.ts';
import type { NeoTodoJudgement } from './pack-contract.ts';

export const NEO_TODO_HOLD_RELEASED = 'The hold was released.';

export const NEO_TODO_FAILURE_NEXT = 'Ask the human how to go on, or take another approach.';

export interface TodoStateFacts {
  todo: NeoTodo;
  order: readonly (Pick<NeoTodo, 'id' | 'state' | 'startedAt'> & { questionOpen?: number })[];
  askOpen: boolean;
  questionOpen: boolean;
  answerPending?: boolean;
  triagePending?: boolean;
  markedDone?: boolean;
  dispatched: boolean;
  live: string | null;
  change: NeoTodoPatch;
  judgement: NeoTodoJudgement;
}

export const NEO_TODO_STALLED_CARD_TAIL =
  ' has nobody working on it, and HyperNeo cannot restart it on its own. Where should it continue, or should it close?';

export const isNeoTodoStalledCard = (text: string) => text.endsWith(NEO_TODO_STALLED_CARD_TAIL);

export const neoQuestionCoversTodo = (
  question: Pick<NeoQuestion, 'state' | 'todos'>,
  todo: Pick<NeoTodo, 'id'>
) => question.state === 'open' && question.todos.includes(todo.id);

export const neoTodoCovered = (
  todo: Pick<NeoTodo, 'id'>,
  cards: readonly Pick<NeoQuestion, 'state' | 'todos'>[]
) => cards.some((card) => neoQuestionCoversTodo(card, todo));

export type NeoTodoPlace = 'waiting' | 'queued' | 'running';

export function neoTodoPlace(
  todo: Pick<NeoTodo, 'id' | 'state' | 'blockedBy' | 'startedAt'>,
  cards: readonly Pick<NeoQuestion, 'state' | 'todos'>[]
): NeoTodoPlace | null {
  if (!['todo', 'doing', 'blocked'].includes(todo.state)) return null;
  if (neoTodoCovered(todo, cards)) return 'waiting';
  const unheld = todo.state === 'blocked' && todo.blockedBy === 'question';
  if (todo.state === 'todo' || (unheld && todo.startedAt === null)) return 'queued';
  return todo.state === 'doing' || unheld ? 'running' : null;
}

export const neoAskQuestionHolds = (
  todos: readonly Pick<NeoTodo, 'id' | 'state' | 'blockedBy' | 'startedAt'>[]
) =>
  todos
    .filter((todo) =>
      todo.state === 'blocked'
        ? todo.startedAt === null || todo.blockedBy === 'question'
        : todo.state === 'todo' && todo.startedAt === null
    )
    .map((todo) => todo.id);

export function neoTodoAwaitsHuman(
  todo: Pick<NeoTodo, 'id'>,
  questions: readonly Pick<NeoQuestion, 'state' | 'todos' | 'text'>[]
): boolean {
  return questions.some(
    (question) => !isNeoTodoStalledCard(question.text) && neoQuestionCoversTodo(question, todo)
  );
}

export interface TodoStateDecision {
  patch: NeoTodoPatch;
  startNext: string | null;
}

export function decideTodoState(facts: TodoStateFacts, now: number): TodoStateDecision {
  const { todo, judgement, change } = facts;
  if (todo.state === 'removed') return { patch: {}, startNext: null };
  if (
    todo.blockedBy === 'needs-human' &&
    judgement.state !== 'done' &&
    change.state !== 'removed' &&
    !facts.markedDone &&
    facts.askOpen &&
    (facts.questionOpen ||
      facts.answerPending ||
      (facts.triagePending && !Object.keys(change).length))
  )
    return {
      patch: Object.fromEntries(
        Object.entries({
          ...change,
          state: 'blocked',
          blockedBy: 'needs-human',
          blockedReason: todo.blockedReason,
          nextAction: todo.nextAction,
        }).filter(
          ([key, value]) => Object.keys(change).length || value !== todo[key as keyof NeoTodo]
        )
      ) as NeoTodoPatch,
      startNext: null,
    };
  let patch = { ...change };
  if (!facts.askOpen && ['todo', 'doing', 'blocked'].includes(todo.state))
    patch = { ...patch, state: 'removed', finishedAt: now };
  const held =
    (todo.blockedBy === 'held' || todo.blockedBy === 'waiting') && !Object.keys(change).length;
  if (patch.state !== 'removed') {
    if (judgement.state === 'done')
      patch = {
        ...patch,
        state: 'done',
        evidence: judgement.evidence,
        finishedAt: todo.finishedAt ?? now,
      };
    else if (judgement.state === 'failed' && !held)
      patch = {
        ...patch,
        state: 'blocked',
        blockedBy: 'failure',
        blockedReason: judgement.reason,
        nextAction: NEO_TODO_FAILURE_NEXT,
      };
    else if (judgement.state === 'blocked' && !held)
      patch = {
        ...patch,
        state: 'blocked',
        blockedBy: 'check',
        blockedReason: judgement.reason,
        nextAction: judgement.reason,
      };
    else if (
      !Object.keys(change).length &&
      todo.state !== 'done' &&
      todo.blockedReason !== NEO_TODO_HOLD_RELEASED &&
      !(
        todo.state === 'blocked' &&
        ['failure', 'stalled', 'held', 'waiting', 'check', 'environment'].includes(
          todo.blockedBy ?? ''
        )
      )
    ) {
      if (
        facts.questionOpen &&
        (todo.blockedBy === 'question' ||
          (facts.dispatched
            ? todo.state === 'doing' && ['done', 'stopped'].includes(facts.live ?? '')
            : todo.state === 'todo'))
      )
        patch = {
          ...patch,
          state: 'blocked',
          blockedBy: 'question',
          blockedReason: 'Waiting for the human to answer.',
          nextAction: 'Answer the question.',
        };
      else if (facts.live === 'failed' || facts.live === 'needs_you')
        patch = {
          ...patch,
          state: 'blocked',
          blockedBy: 'worker',
          blockedReason: `Its session is ${facts.live}.`,
          nextAction: 'Resolve the session blocker.',
        };
      else patch.state = facts.dispatched ? 'doing' : 'todo';
    }
  }
  const state = patch.state ?? todo.state;
  if (patch.state && state !== 'blocked')
    patch = { ...patch, blockedBy: null, blockedReason: null, nextAction: null };
  if (!Object.keys(change).length)
    patch = Object.fromEntries(
      Object.entries(patch).filter(([key, value]) => value !== todo[key as keyof NeoTodo])
    ) as NeoTodoPatch;
  const next =
    facts.askOpen && state === 'done'
      ? facts.order.find((row) => row.id !== todo.id && !['done', 'removed'].includes(row.state))
      : null;
  return {
    patch,
    startNext:
      next?.state === 'todo' && next.startedAt === null && !next.questionOpen ? next.id : null,
  };
}

const recompute = (superpipe({})('neo.todo.recompute') as PipelineAPI)
  .input(['read', 'write', 'now'])
  .pipe((read: () => TodoStateFacts) => read(), 'read', 'facts')
  .pipe(decideTodoState, ['facts', 'now'], 'decision')
  .pipe(
    (write: (decision: TodoStateDecision) => unknown, decision: TodoStateDecision) =>
      write(decision),
    ['write', 'decision'],
    'written'
  );

export const recomputeTodoState = recompute.end('written') as <T>(
  read: () => TodoStateFacts,
  write: (decision: TodoStateDecision) => T,
  now: number
) => T;

export const recomputeTodoStateAsync = recompute.endAsync('written') as <T>(
  read: () => TodoStateFacts,
  write: (decision: TodoStateDecision) => Promise<T>,
  now: number
) => Promise<T>;
