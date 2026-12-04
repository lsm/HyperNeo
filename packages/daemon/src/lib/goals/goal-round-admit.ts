export const GOAL_STEP_SUBMIT = 'goal.step.submit';
export const GOAL_PLACE = 'goal.place';
export const GOAL_ROUND_START = 'goal.round.start';
export const GOAL_NEEDS_HUMAN = 'goal.needs.human';
export const MAX_OPEN_STEPS = 3;
export const GOAL_CONFIRM_CARDS_WIRED = false;

export const roundPromptUuid = (roundId: string) => `goal-round:${roundId}`;

export type GoalRoundAction = 'step' | 'ask' | 'wait' | 'complete';

export interface GoalMeasure {
  observed: string;
  verdict: 'met' | 'near' | 'far' | 'unknown';
  from: number[];
}

interface ConfirmReading {
  id: string;
  answer: string | null;
  eventCursor: number;
  measure: GoalMeasure | null;
}

interface RoundEvent {
  seq: number;
  kind: string;
  detail: Record<string, unknown>;
}

export interface GoalRoundActFacts {
  round: {
    goalId: string;
    outcome: string | null;
    endedAt: number | null;
    sessionId: string | null;
    eventCursor: number;
  } | null;
  goal: {
    id: string;
    title: string;
    revision: number;
    status: string;
    doneTest: string | null;
  } | null;
  openSteps: number;
  events: RoundEvent[];
  latestConfirm: ConfirmReading | null;
}

function confirmed(
  confirm: ConfirmReading | null,
  measure: GoalMeasure,
  events: readonly RoundEvent[]
): boolean {
  if (confirm?.answer !== 'yes' || confirm.measure?.observed !== measure.observed) return false;
  const anchor = confirm.measure.from.reduce(
    (seq, cited) => Math.max(seq, cited),
    confirm.eventCursor
  );
  const answer = events.find(
    ({ kind, detail }) =>
      kind === 'answer' && detail.questionId === confirm.id && detail.answer === 'yes'
  );
  return (
    !!answer &&
    measure.from.includes(answer.seq) &&
    !events.some(
      ({ seq, kind, detail }) =>
        seq > anchor &&
        (kind === 'settle' || (kind === 'edit' && Object.hasOwn(detail, 'doneTest')))
    )
  );
}

export function admitRoundAction(
  facts: GoalRoundActFacts,
  act: {
    action: GoalRoundAction;
    revision: number;
    steps: number;
    sessionId: string | null;
    measure: GoalMeasure;
  }
): string | null {
  const { round, goal, openSteps, events, latestConfirm } = facts;
  const { action, measure } = act;
  if (!round || !goal || round.goalId !== goal.id) return 'not_found: no such goal round.';
  if (!round.sessionId || round.sessionId !== act.sessionId)
    return 'not_round_session: only the round’s own session can end it.';
  if (round.outcome || round.endedAt !== null)
    return 'round_closed: this round already ended with an action.';
  if (goal.status !== 'active') return `goal_inactive: the goal is ${goal.status}.`;
  if (act.revision !== goal.revision)
    return `goal_changed: the goal is at revision ${goal.revision}, not ${act.revision}. Read goal.round.brief again and decide again.`;
  const met = measure.verdict === 'met';
  if (action === 'complete' && !met)
    return 'not_met: the reading must meet the done test to complete.';
  if (met && (action === 'ask' || action === 'complete')) {
    if (
      events.some(
        ({ seq, kind }) =>
          seq > round.eventCursor && kind === 'settle' && !measure.from.includes(seq)
      )
    )
      return 'unmeasured_settle: read goal.round.brief again and cite every new settle.';
    if (openSteps > 0) return 'steps_open: wait for the open steps to settle.';
  }
  if (
    GOAL_CONFIRM_CARDS_WIRED &&
    met &&
    (action === 'step' ||
      (action === 'wait' && openSteps === 0) ||
      (action === 'complete' && !confirmed(latestConfirm, measure, events)))
  )
    return 'met_needs_confirm: ask the human to confirm this reading and cite their yes.';
  const seqs = new Set(events.map(({ seq }) => seq));
  if (
    (!measure.from.length && measure.verdict !== 'unknown') ||
    measure.from.some((seq) => !seqs.has(seq))
  )
    return 'bad_measure: cite existing events from this goal; only unknown may cite none.';
  if (!goal.doneTest?.trim() && action !== 'ask')
    return 'no_standard: ask the human for the goal’s done test.';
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
