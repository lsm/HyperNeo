import type { NeoPackCardSubject } from '@hyperneo/shared/types/neo-ask';
import type { GoalQuestion, GoalRound } from '../../storage/repositories/goal-round-worker.ts';
import type { GoalStep } from '../../storage/repositories/goal-step-worker.ts';
import {
  GOAL_HAS_NO_ASK,
  ROUND_PROMPT_LOST,
  STEP_SUBMIT_FAILED,
  roundEndQuestion,
} from '../goals/goal-round-admit.ts';
import type { NeoSystemCard, NeoSystemCardCodes } from './pack-contract.ts';

export const NEO_GOAL_QUESTION = 'goal-question';
export const NO_OPEN_ASK =
  'no_open_ask: this goal has no open ask for its steps: approve a new one or stop the goal.';

type Told = Record<string, string>;

function roundTold({ number }: Pick<GoalRound, 'number'>, text: string): Told | null {
  if (text === roundEndQuestion(number, null, null)) return { reason: 'roundUndecided' };
  if (text === roundEndQuestion(number, null, ROUND_PROMPT_LOST))
    return { reason: 'roundUndelivered' };
  const failed = roundEndQuestion(number, null, '')!;
  return text.startsWith(failed)
    ? { reason: 'roundFailed', detail: text.slice(failed.length) }
    : null;
}

const PLAIN_REFUSALS: Record<string, string> = {
  ask_settled: 'stepAskClosed',
  place_required: 'stepNoFolder',
  plan_step_signed: 'stepPlanSigned',
};

function refusalTold(refusal: string): Told {
  const plain = PLAIN_REFUSALS[refusal.split(':', 1)[0]];
  if (plain) return { reason: plain };
  if (refusal === NO_OPEN_ASK) return { reason: 'stepNoAsk' };
  return refusal.startsWith(STEP_SUBMIT_FAILED)
    ? { reason: 'stepSubmitFailed', detail: refusal.slice(STEP_SUBMIT_FAILED.length) }
    : { reason: 'stepRefused', detail: refusal };
}

export function neoGoalQuestionSubject(
  title: string,
  { text }: Pick<GoalQuestion, 'text'>,
  round: Pick<GoalRound, 'number'> | null,
  refused: Pick<GoalStep, 'title' | 'handoff'> | null
): NeoPackCardSubject | null {
  if (refused?.handoff)
    return { params: { title, step: refused.title, ...refusalTold(refused.handoff) } };
  if (text === GOAL_HAS_NO_ASK) return { params: { title, reason: 'noAsk' } };
  const told = round && roundTold(round, text);
  return told ? { params: { title, number: `${round.number}`, ...told } } : null;
}

export function neoGoalQuestionCodes({ subject }: NeoSystemCard): NeoSystemCardCodes {
  if (!subject || !('params' in subject)) return {};
  const { reason, ...params } = subject.params;
  return { textCodes: [{ code: `question.goal.${reason}`, params }] };
}
