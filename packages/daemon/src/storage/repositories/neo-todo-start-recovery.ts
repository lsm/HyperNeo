import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoAsk, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef } from '../../lib/drivers/types.ts';
import type { DriverSent } from '../../lib/neo/driver-work.ts';
import type { NeoAskTodoRepository } from './neo-ask-todo-repository.ts';
import type { NeoTodoSessionRepository } from './neo-todo-session-repository.ts';

export const interruptedTodoStart =
  'Start was interrupted; a session may have started without being recorded.';

export function isUnrecordedTodoStart(todo: NeoTodo): boolean {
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
  const ask = store.getAsk(todo.askId);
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
  todo: NeoTodo,
  ask: NeoAsk,
  claimedAt: number,
  recovered: RecoveredStart | null,
  now: number
) {
  const id = todo.id;
  const receipt = store.commitState(
    id,
    {
      state: recovered ? 'doing' : 'todo',
      ...(recovered ? {} : { startedAt: null }),
      reason: null,
      nextAction: null,
    },
    now,
    { state: 'no_opinion' }
  );
  sessions.recordStartInterrupted(id, false);
  if (recovered && receipt.todo?.state !== 'removed') {
    const { ref, startedAt, link, model, effort, sent } = recovered;
    sessions.recordDispatch({
      todoId: id,
      askId: ask.id,
      ref,
      startedAt: startedAt ?? claimedAt,
      link,
      observed: { model: model ?? undefined, effort: effort ?? undefined },
      sent: sent ?? null,
      keepIdentity: true,
    });
  }
  return { todo: receipt.todo!, ask: store.getAsk(ask.id)! };
}

export const recoverNeoTodoStart = (superpipe({})('neo.todo.recover-start-state') as PipelineAPI)
  .input(['store', 'sessions', 'id', 'claimedAt', 'recovered', 'now'])
  .pipe(
    (store: NeoAskTodoRepository, sessions: NeoTodoSessionRepository, id: string) => {
      const todo = store.getTodo(id);
      return { todo, ask: todo && store.getAsk(todo.askId), ref: sessions.readRef(id) };
    },
    ['store', 'sessions', 'id'],
    'facts'
  )
  .pipe(
    (
      { todo, ask, ref }: { todo: NeoTodo | null; ask: NeoAsk | null; ref: WorkRef | null },
      claimedAt: number
    ) =>
      todo && ask && todo.startedAt === claimedAt && isUnrecordedTodoStart(todo) && !ref
        ? { value: { todo, ask } }
        : { reason: null },
    ['facts', 'claimedAt'],
    'result:current'
  )
  .pipe(
    (
      store: NeoAskTodoRepository,
      sessions: NeoTodoSessionRepository,
      { todo, ask }: { todo: NeoTodo; ask: NeoAsk },
      claimedAt: number,
      recovered: RecoveredStart | null,
      now: number
    ) => commitRecovery(store, sessions, todo, ask, claimedAt, recovered, now),
    ['store', 'sessions', 'current', 'claimedAt', 'recovered', 'now'],
    'receipt'
  )
  .end('receipt') as (
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  id: string,
  claimedAt: number,
  recovered: RecoveredStart | null,
  now: number
) => ReturnType<typeof commitRecovery> | undefined;
