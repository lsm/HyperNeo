export const GOAL_STEP_SUBMIT = 'goal.step.submit';
export const MAX_OPEN_STEPS = 3;

export type GoalRoundAction = 'step' | 'ask' | 'wait' | 'complete';

export interface GoalRoundActFacts {
  round: { goalId: string; outcome: string | null } | null;
  goal: { id: string; revision: number; status: string } | null;
  openSteps: number;
}

export function admitRoundAction(
  facts: GoalRoundActFacts,
  act: { action: GoalRoundAction; revision: number; steps: number }
): string | null {
  const { round, goal, openSteps } = facts;
  if (!round || !goal || round.goalId !== goal.id) return 'not_found: no such goal round.';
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
