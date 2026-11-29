export const GOAL_STEP_SUBMIT = 'goal.step.submit';
export const GOAL_PLACE = 'goal.place';
export const GOAL_ROUND_START = 'goal.round.start';
export const GOAL_NEEDS_HUMAN = 'goal.needs.human';
export const MAX_OPEN_STEPS = 3;

export const roundPromptUuid = (roundId: string) => `goal-round:${roundId}`;

export type GoalRoundAction = 'step' | 'ask' | 'wait' | 'complete';

export interface GoalRoundActFacts {
  round: { goalId: string; outcome: string | null; sessionId: string | null } | null;
  goal: { id: string; title: string; revision: number; status: string } | null;
  openSteps: number;
}

export function admitRoundAction(
  facts: GoalRoundActFacts,
  act: { action: GoalRoundAction; revision: number; steps: number; sessionId: string | null }
): string | null {
  const { round, goal, openSteps } = facts;
  if (!round || !goal || round.goalId !== goal.id) return 'not_found: no such goal round.';
  if (!round.sessionId || round.sessionId !== act.sessionId)
    return 'not_round_session: only the round’s own session can end it.';
  if (round.outcome) return 'round_closed: this round already ended with an action.';
  if (goal.status !== 'active') return `goal_inactive: the goal is ${goal.status}.`;
  if (act.revision !== goal.revision)
    return `goal_changed: the goal is at revision ${goal.revision}, not ${act.revision}. Read goal.round.brief again and decide again.`;
  if (act.action === 'step' && openSteps + act.steps > MAX_OPEN_STEPS)
    return `too_many_open_steps: ${openSteps} steps are open and at most ${MAX_OPEN_STEPS} may be; hand off fewer or wait.`;
  if (act.action === 'wait' && openSteps === 0)
    return 'nothing_open: wait needs an open step; hand off a step, ask or complete.';
  return null;
}

export type GoalPlace = 'human' | 'thinking' | 'think' | 'wait';

export interface GoalPlaceFacts {
  status: string;
  unansweredQuestions: number;
  running: boolean;
  lastCursor: number | null;
  lastSeq: number;
  openSteps: number;
}

export function placeOf(facts: GoalPlaceFacts): GoalPlace | null {
  if (facts.status !== 'active') return null;
  if (facts.unansweredQuestions > 0) return 'human';
  if (facts.running) return 'thinking';
  return facts.lastSeq > (facts.lastCursor ?? 0) || facts.openSteps === 0 ? 'think' : 'wait';
}

export function roundEndQuestion(
  number: number,
  outcome: string | null,
  failure: string | null
): string | null {
  if (failure !== null) return `Round ${number} could not start: ${failure}`;
  return outcome ? null : `Round ${number} ended without a decision.`;
}
