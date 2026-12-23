export const GOAL_STEP_SUBMIT = 'goal.step.submit';
export const GOAL_PLACE = 'goal.place';
export const GOAL_WAKE = 'goal.wake';
export const GOAL_ROUND_START = 'goal.round.start';
export const GOAL_NEEDS_HUMAN = 'goal.needs.human';
export const MAX_OPEN_STEPS = 3;
export const MAX_UNCHANGED_TIMED_WAITS = 3;
const MAX_WAIT_MS = 30 * 86_400_000;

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
  totalSteps: number;
  events: RoundEvent[];
  latestConfirm: ConfirmReading | null;
  recentRounds: { waitUntil: number | null; measure: GoalMeasure | null }[];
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
      kind === 'answer' &&
      detail.questionId === confirm.id &&
      detail.answer === 'yes' &&
      detail.answeredBy === 'button'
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
    until?: number;
    now: number;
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
  if (act.action === 'step') {
    const created = facts.events[0];
    const limit = created?.kind === 'create' ? created.detail.stepLimit : undefined;
    if (typeof limit === 'number' && facts.totalSteps + act.steps > limit)
      return `step_limit: ${facts.totalSteps} of ${limit} steps already allocated. Reduce the batch to fit or ask the human if no steps remain.`;
  }
  if (action === 'wait') {
    const { until, now } = act;
    if (until === undefined)
      return openSteps === 0 ? 'nothing_open: wait needs an open step or a deadline.' : null;
    if (!Number.isSafeInteger(until) || until <= now || until > now + MAX_WAIT_MS)
      return 'bad_until: the deadline must be after now and within 30 days.';
    const { recentRounds } = facts;
    if (
      recentRounds.length === MAX_UNCHANGED_TIMED_WAITS &&
      recentRounds.every(
        (round) => round.waitUntil !== null && round.measure?.observed === measure.observed
      )
    )
      return 'wait_unchanged: three timed waits in a row saw this reading; ask or hand off a step.';
  }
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
  waitUntil: number | null;
}

export function placeOf(facts: GoalPlaceFacts, now: number): GoalPlace | null {
  if (facts.status !== 'active') return null;
  if (facts.unansweredQuestions > 0) return 'human';
  if (facts.running) return 'thinking';
  if (facts.lastSeq > (facts.lastCursor ?? 0)) return 'think';
  if (facts.openSteps > 0 || (facts.waitUntil !== null && now < facts.waitUntil)) return 'wait';
  return 'think';
}

export const ROUND_PROMPT_LOST = 'its prompt was not delivered';
export const STEP_SUBMIT_FAILED = 'submit_failed: the step could not be handed to its sink: ';
export const GOAL_HAS_NO_ASK =
  'This goal has no open ask for its steps: approve a new one or stop the goal.';
export const REFUSED_STEP = 'step-refused:';

export function roundEndQuestion(
  number: number,
  outcome: string | null,
  failure: string | null
): string | null {
  if (failure !== null) return `Round ${number} could not start: ${failure}`;
  return outcome ? null : `Round ${number} ended without a decision.`;
}
