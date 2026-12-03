import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';
import type { NeoTodoSessionRepository } from '../../storage/repositories/neo-todo-session-repository.ts';
import type { WorkRef } from '../drivers/types.ts';
import { neoDerivedId } from './derived-id.ts';
import { isNeoCardWait, isNeoTodoStalledCard } from './todo-state.ts';

type Turn = { id: string; at: number; message: string };
type Blocker = { kind: 'needs-human' | 'environment'; reason: string };
export function parseNeoWorkerBlocker(message: string): Blocker | null {
  const match = message
    .replace(/\r?\n$/, '')
    .split(/\r?\n/)
    .at(-1)
    ?.match(/^Blocked \((needs_human|environment)\): (.+)$/);
  return match?.[2].trim()
    ? { kind: match[1] === 'needs_human' ? 'needs-human' : 'environment', reason: match[2].trim() }
    : null;
}

export const recordWorkerBlocker = (superpipe({})('neo.worker-final-blocker') as PipelineAPI)
  .input(['store', 'sessions', 'expected', 'ref', 'dispatchId', 'turn', 'now'])
  .pipe(
    (turn: Turn) => {
      const blocker = parseNeoWorkerBlocker(turn.message);
      return blocker ? { value: blocker } : { reason: null };
    },
    'turn',
    'result:blocker'
  )
  .pipe(
    (
      store: NeoAskTodoRepository,
      sessions: NeoTodoSessionRepository,
      expected: NeoTodo,
      ref: WorkRef,
      dispatchId: string,
      turn: Turn
    ) => {
      const todo = store.getTodo(expected.id),
        current = sessions.readRef(expected.id);
      const ask = todo && store.getAsk(todo.askId),
        input = sessions.inputs.list(expected.id).at(-1);
      const prior = sessions.readNudge(expected.id)?.blockerReport;
      const key = neoDerivedId(JSON.stringify([dispatchId, turn.id, turn.message]));
      const focused = ask?.focusedSession;
      return todo &&
        ask?.status === 'open' &&
        todo.updatedAt === expected.updatedAt &&
        ['doing', 'blocked'].includes(todo.state) &&
        todo.blockedBy !== 'held' &&
        (todo.blockedBy !== 'waiting' || isNeoCardWait(todo)) &&
        current?.adapter === ref.adapter &&
        current.id === ref.id &&
        current.daemon === ref.daemon &&
        input?.id === dispatchId &&
        input.acceptedAt <= turn.at &&
        !(
          focused?.adapter === ref.adapter &&
          focused.id === ref.id &&
          focused.daemon === ref.daemon
        ) &&
        prior?.id !== key &&
        !(prior?.dispatchId === dispatchId && prior.at > turn.at)
        ? { value: { todo, key } }
        : { reason: null };
    },
    ['store', 'sessions', 'expected', 'ref', 'dispatchId', 'turn'],
    'result:scope'
  )
  .pipe(
    (
      store: NeoAskTodoRepository,
      sessions: NeoTodoSessionRepository,
      scope: { todo: NeoTodo; key: string },
      blocker: Blocker,
      ref: WorkRef,
      dispatchId: string,
      turn: Turn,
      now: number
    ) => {
      const { todo } = scope;
      if (blocker.kind === 'needs-human') {
        for (const question of store.listQuestions(todo.askId))
          if (
            question.todoId === todo.id &&
            question.state === 'open' &&
            isNeoTodoStalledCard(question.text)
          )
            store.retireQuestion(
              question,
              'its worker reported a blocker for Neo to triage',
              null,
              now
            );
      }
      const result = store.updateTodo(
        todo,
        {
          ...(blocker.kind === 'environment' && {
            state: 'blocked',
            blockedBy: 'environment',
            blockedReason: blocker.reason,
            nextAction: 'Resolve the environment failure, then retry or escalate.',
          }),
          report: turn.message,
        },
        now
      );
      const prior = sessions.readNudge(todo.id)?.blockerReport;
      const unchanged =
        blocker.kind === 'environment' &&
        todo.state === 'blocked' &&
        todo.blockedBy === 'environment' &&
        todo.blockedReason === blocker.reason;
      sessions.recordNudge(todo.id, {
        ...(sessions.readNudge(todo.id) ?? { since: now, nudges: 0 }),
        blockerReport:
          unchanged && prior
            ? {
                ...prior,
                dispatchId,
                ...(prior.triagedAt !== undefined ? { triagedAt: result.updatedAt } : {}),
              }
            : {
                id: scope.key,
                dispatchId,
                at: turn.at,
                ...(blocker.kind === 'needs-human' ? { triagedAt: result.updatedAt } : {}),
              },
      });
      return result;
    },
    ['store', 'sessions', 'scope', 'blocker', 'ref', 'dispatchId', 'turn', 'now'],
    'result'
  )
  .end('result') as (
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  expected: NeoTodo,
  ref: WorkRef,
  dispatchId: string,
  turn: Turn,
  now: number
) => NeoTodo | null;
