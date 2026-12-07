import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef } from '../../lib/drivers/types.ts';
import type { DriverSent } from '../../lib/neo/driver-work.ts';
import type { NeoAskTodoRepository } from './neo-ask-todo-repository.ts';
import type { NeoTodoSessionRepository } from './neo-todo-session-repository.ts';

export const interruptedTodoStart =
  'Start was interrupted; a session may have started without being recorded.';

function isUnrecordedTodoStart(todo: NeoTodo): boolean {
  return (
    todo.state === 'doing' ||
    (todo.state === 'blocked' &&
      todo.blockedBy === 'failure' &&
      todo.blockedReason === interruptedTodoStart)
  );
}

export function readTodoStartRecovery(
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  id: string
) {
  const todo = store.getTodo(id);
  const target = sessions.get(id);
  if (
    !todo ||
    todo.startedAt === null ||
    !isUnrecordedTodoStart(todo) ||
    sessions.readRef(id) ||
    (target?.verb !== 'send' && target?.verb !== 'start')
  )
    return null;
  const ask = store.getMatter(todo.askId);
  const input = sessions.inputs
    .list(id)
    .findLast((input) => input.acceptedAt >= todo.startedAt! && input.target.verb !== 'todo');
  return ask ? { todo, ask, target, input, claimedAt: todo.startedAt } : null;
}

export type TodoStartRecovery = NonNullable<ReturnType<typeof readTodoStartRecovery>>;
export type RecoveredStart = {
  ref: WorkRef;
  startedAt?: number;
  link?: string;
  model?: string | null;
  effort?: string | null;
  sent?: DriverSent;
};

function commitRecovery(
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  { todo, ask, claimedAt }: TodoStartRecovery,
  recovered: RecoveredStart | null,
  now: number
) {
  const { id } = todo;
  const receipt = store.commitState(
    id,
    { state: recovered ? 'doing' : 'todo', startedAt: recovered ? claimedAt : null, reason: null },
    now,
    { state: 'no_opinion' }
  );
  sessions.recordStartInterrupted(id, false);
  if (recovered && receipt.todo?.state !== 'removed')
    sessions.recordDispatch({
      ...recovered,
      todoId: id,
      askId: ask.id,
      startedAt: recovered.startedAt ?? claimedAt,
      observed: { model: recovered.model ?? undefined, effort: recovered.effort ?? undefined },
      sent: recovered.sent ?? null,
      keepIdentity: true,
    });
  return { todo: receipt.todo!, ask: store.getMatter(ask.id)! };
}

export const recoverNeoTodoStart = (superpipe({})('neo.todo.recover-start-state') as PipelineAPI)
  .input(['store', 'sessions', 'id', 'claimedAt', 'recovered', 'now'])
  .pipe(readTodoStartRecovery, ['store', 'sessions', 'id'], 'candidate')
  .pipe(
    (candidate: TodoStartRecovery | null, claimedAt: number) =>
      candidate?.claimedAt === claimedAt ? { value: candidate } : { reason: null },
    ['candidate', 'claimedAt'],
    'result:current'
  )
  .pipe(commitRecovery, ['store', 'sessions', 'current', 'recovered', 'now'], 'receipt')
  .end('receipt') as (
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  id: string,
  claimedAt: number,
  recovered: RecoveredStart | null,
  now: number
) => ReturnType<typeof commitRecovery> | undefined;
