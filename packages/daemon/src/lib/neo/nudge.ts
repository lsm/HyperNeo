import type { NeoAsk, NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef, WorkStatus } from '../drivers/types.ts';
import {
  advanceFollowThrough,
  type FollowThroughIncident,
  preserveFollowThroughStatus,
} from '../work-queue/follow-through.ts';
import { isNeoFocusedWorker, neoTodoCovered } from './todo-state.ts';

type NudgeWorker = {
  todo: Pick<NeoTodo, 'state'>;
  ask: Pick<NeoAsk, 'status' | 'focusedSession'>;
  ref: WorkRef;
};

type NudgeFacts = NudgeWorker & {
  todo: Pick<NeoTodo, 'id' | 'state' | 'instruction' | 'startedAt' | 'createdAt'>;
  ask: Pick<NeoAsk, 'status' | 'focusedSession' | 'originMessageId'>;
  verb: string | undefined;
  prior: FollowThroughIncident | null;
  cards: readonly Pick<NeoQuestion, 'state' | 'todos'>[];
  lastDeliveryAt: number | null;
};

export type NudgeLive = {
  status: WorkStatus;
  lastActivityAt: number;
  lastReplyAt?: number;
  lastInputAt?: number | null;
};

export function canNudgeWorker({ todo, ask, ref }: NudgeWorker): boolean {
  return todo.state === 'doing' && ask.status === 'open' && !isNeoFocusedWorker(ask, ref);
}

export function mayContinueCutTurn(
  facts: Pick<NudgeFacts, 'todo' | 'ask' | 'ref' | 'cards'>,
  inputs: readonly { acceptedAt: number; outcome: unknown }[],
  cutAt: number
): boolean {
  return (
    canNudgeWorker(facts) &&
    !neoTodoCovered(facts.todo, facts.cards) &&
    !inputs.some((input) => input.acceptedAt > cutAt || input.outcome === null)
  );
}

function mayNudge(facts: NudgeFacts, live: NudgeLive): boolean {
  return (
    canNudgeWorker(facts) &&
    live.status !== 'queued' &&
    live.status !== 'needs_you' &&
    !neoTodoCovered(facts.todo, facts.cards)
  );
}

function blockerHoldsNudge(
  { prior, lastDeliveryAt }: Pick<NudgeFacts, 'prior' | 'lastDeliveryAt'>,
  live: NudgeLive
): boolean {
  const blocker = prior?.blockerReport;
  return (
    blocker?.triagedAt !== undefined &&
    blocker.at >= Math.max(live.lastActivityAt, lastDeliveryAt ?? 0, live.lastInputAt ?? 0)
  );
}

export function needsTranscriptInput(facts: NudgeFacts, live: NudgeLive): boolean {
  return live.lastInputAt === undefined && mayNudge(facts, live) && blockerHoldsNudge(facts, live);
}

export function decideNeoTodoNudge(facts: NudgeFacts, live: NudgeLive, now: number, move: boolean) {
  const { todo, ask, verb, prior, lastDeliveryAt } = facts;
  if (!mayNudge(facts, live) || blockerHoldsNudge(facts, live)) return null;
  const blocker = prior?.blockerReport;
  const resumedAt = Math.max(lastDeliveryAt ?? 0, live.lastInputAt ?? 0);
  const since = Math.max(
    todo.startedAt ?? todo.createdAt,
    live.lastReplyAt ?? live.lastActivityAt,
    blocker?.triagedAt !== undefined && resumedAt > blocker.at ? resumedAt : 0
  );
  const follow = {
    remind: !ask.originMessageId?.startsWith('neo-track:'),
    redispatch: !!todo.instruction && verb === 'start',
    move,
  };
  const { incident, plan, next } = advanceFollowThrough(
    prior,
    { since, live: live.status, idle: ['done', 'stopped'].includes(live.status) },
    now,
    follow
  );
  return { follow, incident, plan, next: preserveFollowThroughStatus(next, prior) };
}

export const NUDGE_STEPS = 3;

export function planNudge(
  incident: { since: number; nudges: number },
  now: number,
  step = 20 * 60_000
) {
  const due = Math.min(NUDGE_STEPS, Math.floor((now - incident.since) / step));
  return due <= incident.nudges || due < 1
    ? null
    : { kind: due === NUDGE_STEPS ? ('escalate' as const) : ('remind' as const), nudges: due };
}
