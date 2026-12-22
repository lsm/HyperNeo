import type { SessionGoal } from './types/session-goal.ts';

interface Reading {
  observed: string;
  verdict: 'met' | 'near' | 'far' | 'unknown';
  from: readonly number[];
}

interface Round {
  id: string;
  observedRevision: number;
  measure: Reading | null;
  endedAt: number | null;
  waitUntil: number | null;
  note: string;
}

interface Question {
  id: string;
  cardId: string | null;
  answeredAt: number | null;
  askedAt: number;
}

interface Step {
  id: string;
  status: 'open' | 'settled';
  title: string;
  working: boolean;
  note: string;
}

interface Facts {
  goal: Pick<SessionGoal, 'status' | 'revision'>;
  place: 'human' | 'think' | 'thinking' | 'wait' | null;
  rounds: readonly Round[];
  questions: readonly Question[];
  actionableCardIds: ReadonlySet<string>;
  steps: readonly Step[];
  now: number;
}

type Next =
  | { kind: 'completed' | 'stopped' | 'paused' | 'unscheduled' }
  | { kind: 'queued' | 'thinking' | 'recovering' }
  | { kind: 'needs_answer'; questionId: string; cardId: string; remaining: number }
  | { kind: 'working'; stepId: string; title: string; count: number }
  | { kind: 'waiting_step'; stepId: string; title: string; note: string }
  | { kind: 'waiting_time'; until: number; note: string };

export interface GoalReadingSource {
  seq: number;
  at: number;
  stepId: string;
  outcome: 'done' | 'failed' | 'dropped';
  handoff: string;
}

export interface GoalSummary {
  next: Next;
  reading:
    | (Reading & { roundId: string; endedAt: number | null; sources?: GoalReadingSource[] })
    | null;
}

function nextAction(facts: Facts): Next {
  const { goal, place, questions, actionableCardIds, steps, rounds, now } = facts;
  if (goal.status === 'archived') return { kind: 'stopped' };
  if (goal.status !== 'active') return { kind: goal.status };
  if (!place) return { kind: 'unscheduled' };
  if (place === 'human') {
    const actionable = questions
      .filter((q) => q.answeredAt === null && q.cardId && actionableCardIds.has(q.cardId))
      .sort((a, b) => a.askedAt - b.askedAt);
    const first = actionable[0];
    if (!first?.cardId) return { kind: 'recovering' };
    return {
      kind: 'needs_answer',
      questionId: first.id,
      cardId: first.cardId,
      remaining: actionable.length - 1,
    };
  }
  if (place === 'thinking') return { kind: 'thinking' };
  if (place === 'think') return { kind: 'queued' };
  const open = steps.filter((step) => step.status === 'open');
  const running = open.filter((step) => step.working);
  const current = running[0];
  if (current)
    return { kind: 'working', stepId: current.id, title: current.title, count: running.length };
  const waiting = open[0];
  if (waiting)
    return { kind: 'waiting_step', stepId: waiting.id, title: waiting.title, note: waiting.note };
  const latest = rounds[0];
  if (latest && latest.waitUntil !== null && latest.waitUntil > now)
    return { kind: 'waiting_time', until: latest.waitUntil, note: latest.note };
  return { kind: 'unscheduled' };
}

export function summarizeGoal(facts: Facts): GoalSummary {
  const round = facts.rounds.find(
    (r) => r.observedRevision + 1 === facts.goal.revision && r.measure !== null
  );
  return {
    next: nextAction(facts),
    reading: round?.measure
      ? { ...round.measure, roundId: round.id, endedAt: round.endedAt }
      : null,
  };
}
