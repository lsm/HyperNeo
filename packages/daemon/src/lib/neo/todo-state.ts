import {
  isNeoCardWait,
  type NeoAsk,
  type NeoQuestion,
  type NeoTodo,
} from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoTodoPatch } from '../../storage/repositories/neo-ask-todo-repository.ts';
import type { WorkRef } from '../drivers/types.ts';
import type { NeoRoutingRefusal, NeoTodoJudgement } from './pack-contract.ts';
import { type NeoWorkerFolder, requireWorkerFolderClean } from './todo-completion.ts';

export const NEO_TODO_HOLD_RELEASED = 'The hold was released.';

export const NEO_TODO_FAILURE_NEXT = 'Ask the human how to go on, or take another approach.';

export const planNeoRoutingRefusal = (
  { reason, retryAt }: NeoRoutingRefusal,
  now: number
): NeoTodoPatch =>
  retryAt === undefined
    ? {
        state: 'blocked',
        blockedBy: 'failure',
        blockedReason: reason,
        nextAction: NEO_TODO_FAILURE_NEXT,
      }
    : {
        state: 'blocked',
        blockedBy: 'waiting',
        wait: { since: now, reviewAt: retryAt },
        blockedReason: reason,
        nextAction: 'It resumes when the wait ends.',
      };

export interface TodoStateFacts {
  todo: NeoTodo;
  order: readonly Pick<NeoTodo, 'id' | 'state' | 'startedAt'>[];
  matterOpen: boolean;
  cardOpen: boolean;
  approvalOpen: boolean;
  dispatched: boolean;
  live: string | null;
  change: NeoTodoPatch;
  judgement: NeoTodoJudgement;
  folder: NeoWorkerFolder | null;
}

export function isNeoFocusedWorker(ask: Pick<NeoAsk, 'focusedSession'>, ref: WorkRef): boolean {
  const focused = ask.focusedSession;
  return focused?.adapter === ref.adapter && focused.id === ref.id && focused.daemon === ref.daemon;
}

export const neoQuestionCoversTodo = (
  question: Pick<NeoQuestion, 'state' | 'todos'>,
  todo: Pick<NeoTodo, 'id'>
) => question.state === 'open' && question.todos.includes(todo.id);

export const neoTodoCovered = (
  todo: Pick<NeoTodo, 'id'>,
  cards: readonly Pick<NeoQuestion, 'state' | 'todos'>[]
) => cards.some((card) => neoQuestionCoversTodo(card, todo));

export const isNeoDaemonTimedWait = (todo: Pick<NeoTodo, 'blockedBy' | 'wait'>) =>
  todo.blockedBy === 'waiting' &&
  !!todo.wait &&
  (!!todo.wait.driverLimit || (!!todo.wait.resumeWorker && !todo.wait.until));

export type NeoTodoPlace = 'waiting' | 'queued' | 'running';

export function neoTodoPlace(
  todo: Pick<NeoTodo, 'id' | 'state' | 'blockedBy' | 'startedAt'>,
  cards: readonly Pick<NeoQuestion, 'state' | 'todos'>[]
): NeoTodoPlace | null {
  if (!['todo', 'doing', 'blocked'].includes(todo.state)) return null;
  if (neoTodoCovered(todo, cards)) return 'waiting';
  if (todo.state === 'todo') return 'queued';
  return todo.state === 'doing' ? 'running' : null;
}

export const neoAskQuestionHolds = (
  todos: readonly Pick<NeoTodo, 'id' | 'state' | 'blockedBy' | 'startedAt'>[]
) =>
  todos
    .filter(
      (todo) => (todo.state === 'blocked' || todo.state === 'todo') && todo.startedAt === null
    )
    .map((todo) => todo.id);

export { isNeoCardWait };

export const isNeoTodoWorking = (todo: Pick<NeoTodo, 'state' | 'blockedBy' | 'wait'>) =>
  todo.state === 'doing' || isNeoCardWait(todo);

export interface TodoStateDecision {
  patch: NeoTodoPatch;
  startNext: string | null;
}

function applyCardWait(
  todo: NeoTodo,
  patch: NeoTodoPatch,
  cardOpen: boolean,
  now: number
): NeoTodoPatch {
  if (todo.state === 'done') return patch;
  if (!cardOpen)
    return isNeoCardWait(todo) && !Object.keys(patch).length
      ? { state: todo.startedAt === null ? 'todo' : 'doing' }
      : patch;
  const state = patch.state ?? todo.state;
  const leavingWait =
    (todo.blockedBy === 'held' || todo.blockedBy === 'waiting') &&
    state === 'blocked' &&
    patch.blockedBy !== undefined &&
    !['held', 'waiting', 'failure'].includes(patch.blockedBy ?? '');
  return state === 'todo' || state === 'doing' || leavingWait
    ? {
        ...patch,
        state: 'blocked',
        blockedBy: 'waiting',
        wait: isNeoCardWait(todo) ? todo.wait : { since: now },
        blockedReason: 'Waiting for the human to answer.',
        nextAction: 'Answer the card.',
      }
    : patch;
}

export function decideTodoState(facts: TodoStateFacts, now: number): TodoStateDecision {
  const { todo, change } = facts;
  const judgement: NeoTodoJudgement =
    facts.judgement.state === 'done' && facts.approvalOpen
      ? { state: 'no_opinion' }
      : facts.judgement;
  if (todo.state === 'removed') return { patch: {}, startNext: null };
  let patch = { ...change };
  if (!facts.matterOpen && ['todo', 'doing', 'blocked'].includes(todo.state))
    patch = { ...patch, state: 'removed', finishedAt: now };
  const held =
    (todo.blockedBy === 'held' || (todo.blockedBy === 'waiting' && !isNeoCardWait(todo))) &&
    !Object.keys(change).length;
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
        ['failure', 'stalled', 'worktree', 'held', 'waiting', 'check', 'environment'].includes(
          todo.blockedBy ?? ''
        )
      )
    ) {
      if (!facts.cardOpen && (facts.live === 'failed' || facts.live === 'needs_you'))
        patch = {
          ...patch,
          state: 'blocked',
          blockedBy: 'worker',
          blockedReason: `Its session is ${facts.live}.`,
          nextAction: 'Resolve the session blocker.',
        };
      else if (!facts.cardOpen || todo.state !== 'blocked')
        patch.state = facts.dispatched ? 'doing' : 'todo';
    }
  }
  patch = applyCardWait(todo, patch, facts.cardOpen, now);
  patch = requireWorkerFolderClean({ todo, patch }, facts.folder);
  const state = patch.state ?? todo.state;
  if (patch.state && state !== 'blocked')
    patch = { ...patch, blockedBy: null, blockedReason: null, nextAction: null };
  if (!Object.keys(change).length || patch.blockedBy === 'worktree')
    patch = Object.fromEntries(
      Object.entries(patch).filter(([key, value]) => value !== todo[key as keyof NeoTodo])
    ) as NeoTodoPatch;
  const next =
    facts.matterOpen && state === 'done'
      ? facts.order.find((row) => row.id !== todo.id && !['done', 'removed'].includes(row.state))
      : null;
  return {
    patch,
    startNext: next?.state === 'todo' && next.startedAt === null ? next.id : null,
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
