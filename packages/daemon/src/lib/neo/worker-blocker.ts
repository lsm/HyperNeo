import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoTodo, NeoTodoCheck } from '@hyperneo/shared/types/neo-ask';
import type {
  NeoAskTodoRepository,
  NeoTodoPatch,
} from '../../storage/repositories/neo-ask-todo-repository.ts';
import type { NeoTodoSessionRepository } from '../../storage/repositories/neo-todo-session-repository.ts';
import type { WorkRef } from '../drivers/types.ts';
import { neoDerivedId } from './derived-id.ts';
import type { NeoPack } from './pack-contract.ts';
import { admitNeoTodoWait, planNeoTodoEdit, requireNeoHoldCardClear } from './todo-operations.ts';
import { isNeoCardWait, isNeoFocusedWorker } from './todo-state.ts';

type Turn = { id: string; at: number; message: string };
export type NeoWorkerBlocker =
  | { kind: 'needs-human' | 'environment'; reason: string }
  | { kind: 'waiting'; reason: string; until: NeoTodoCheck }
  | { kind: 'waiting'; reason: string; minutes: number };
export function parseNeoWorkerBlocker(
  message: string,
  packs: readonly NeoPack[] = []
): NeoWorkerBlocker | null {
  const match = message
    .replace(/\r?\n$/, '')
    .split(/\r?\n/)
    .at(-1)
    ?.match(/^Blocked \((needs_human|environment|waiting)\): (.+)$/);
  const reason = match?.[2].trim();
  if (!reason) return null;
  if (match?.[1] === 'waiting') {
    const timed = reason.match(/^(\d{1,5}) min: (.+)$/);
    if (timed) return { kind: 'waiting', reason: timed[2].trim(), minutes: Number(timed[1]) };
    const until = packs.map((pack) => pack.todos?.wait?.fromWorkerReport?.(reason)).find(Boolean);
    return until ? { kind: 'waiting', reason, until } : null;
  }
  return { kind: match?.[1] === 'needs_human' ? 'needs-human' : 'environment', reason };
}

export const neoWorkerAwaitsHuman = (report: string | null | undefined, live: string | null) => {
  const blocker = parseNeoWorkerBlocker(report ?? '');
  return live === 'needs_you' || blocker?.kind === 'needs-human' || blocker?.kind === 'environment';
};

function readWorkerBlockerFacts(
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  { id }: NeoTodo,
  blocker: NeoWorkerBlocker
) {
  const todo = store.getTodo(id);
  return {
    todo,
    ask: todo && store.getMatter(todo.askId),
    current: sessions.readRef(id),
    input: sessions.inputs.list(id).at(-1),
    nudge: sessions.readNudge(id),
    cards:
      !todo || blocker.kind === 'environment'
        ? []
        : blocker.kind === 'waiting'
          ? store.todoCards(todo)
          : store.listQuestions(todo.askId),
  };
}

type BlockerFacts = ReturnType<typeof readWorkerBlockerFacts>;

export const recordWorkerBlocker = (superpipe({})('neo.worker-final-blocker') as PipelineAPI)
  .input(['store', 'sessions', 'expected', 'ref', 'dispatchId', 'turn', 'now', 'blocker'])
  .pipe(readWorkerBlockerFacts, ['store', 'sessions', 'expected', 'blocker'], 'facts')
  .pipe(
    (
      { todo, current, ask, input, nudge }: BlockerFacts,
      expected: NeoTodo,
      ref: WorkRef,
      dispatchId: string,
      turn: Turn
    ) => {
      const prior = nudge?.blockerReport;
      const key = neoDerivedId(JSON.stringify([dispatchId, turn.id, turn.message]));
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
        !isNeoFocusedWorker(ask, ref) &&
        prior?.id !== key &&
        !(prior?.dispatchId === dispatchId && prior.at > turn.at)
        ? { value: { todo, key } }
        : { reason: null };
    },
    ['facts', 'expected', 'ref', 'dispatchId', 'turn'],
    'result:outcome'
  )
  .pipe(
    (
      { cards }: BlockerFacts,
      scope: { todo: NeoTodo; key: string },
      blocker: NeoWorkerBlocker,
      now: number
    ) => {
      const { todo } = scope;
      if (blocker.kind !== 'waiting') return { value: { ...scope, patch: {} } };
      const admitted = admitNeoTodoWait(
        {
          todoId: todo.id,
          reason: blocker.reason,
          prompt: null,
          ...('until' in blocker
            ? { until: blocker.until }
            : { reviewAt: now + blocker.minutes * 60_000 }),
        },
        now
      );
      if ('reason' in admitted) return { reason: null };
      const input = { ...admitted.value, resumeWorker: true as const };
      const gate = requireNeoHoldCardClear(todo, input, cards);
      if ('reason' in gate) return { reason: null };
      const plan = planNeoTodoEdit(todo, input, now);
      return 'value' in plan ? { value: { ...scope, patch: plan.value.patch } } : { reason: null };
    },
    ['facts', 'outcome', 'blocker', 'now'],
    'result:outcome'
  )
  .pipe(
    (
      store: NeoAskTodoRepository,
      sessions: NeoTodoSessionRepository,
      { todo, key, patch }: { todo: NeoTodo; key: string; patch: NeoTodoPatch },
      { nudge }: BlockerFacts,
      blocker: NeoWorkerBlocker,
      dispatchId: string,
      turn: Turn,
      now: number
    ) => {
      const result = store.updateTodo(
        todo,
        {
          ...patch,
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
      const prior = nudge?.blockerReport;
      const unchanged =
        blocker.kind === 'environment' &&
        todo.state === 'blocked' &&
        todo.blockedBy === 'environment' &&
        todo.blockedReason === blocker.reason;
      sessions.recordNudge(todo.id, {
        ...(nudge ?? { since: now, nudges: 0 }),
        blockerReport:
          unchanged && prior
            ? {
                ...prior,
                dispatchId,
                ...(prior.triagedAt !== undefined ? { triagedAt: result.updatedAt } : {}),
              }
            : {
                id: key,
                dispatchId,
                at: turn.at,
                ...(blocker.kind === 'needs-human' ? { triagedAt: result.updatedAt } : {}),
              },
      });
      return result;
    },
    ['store', 'sessions', 'outcome', 'facts', 'blocker', 'dispatchId', 'turn', 'now'],
    'outcome'
  )
  .end('outcome') as (
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  expected: NeoTodo,
  ref: WorkRef,
  dispatchId: string,
  turn: Turn,
  now: number,
  blocker: NeoWorkerBlocker
) => NeoTodo | null;
