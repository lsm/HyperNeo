import type { NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import type { SessionGoal } from '@hyperneo/shared/types/session-goal';
import { t } from '../lib/i18n/index.ts';

type GoalPlace = 'human' | 'thinking' | 'think' | 'wait';
export type GoalQuestion = {
  id: string;
  text: string;
  askedAt: number;
  answeredAt: number | null;
  answer: string | null;
  cardId: string | null;
};
export type GoalRound = {
  id: string;
  number: number;
  startedAt: number;
  outcome: string | null;
  note: string;
};
export type GoalStep = {
  id: string;
  roundId: string | null;
  sinkRef: string | null;
  title: string;
  status: 'open' | 'settled';
  working: boolean;
  note: string;
  outcome: 'done' | 'failed' | 'dropped' | null;
  handoff: string | null;
};
export type GoalState = {
  place: GoalPlace | null;
  questions: GoalQuestion[];
  rounds: GoalRound[];
  steps: GoalStep[];
};
export type GoalRow = { goal: SessionGoal; state: GoalState; cards: NeoQuestionEntry[] };
export type Group = 'needs' | 'progress' | 'paused' | 'finished';
export type Dot = 'deciding' | 'working' | 'idle';

export const openQuestions = (state: GoalState) =>
  state.questions.filter((q) => q.answeredAt === null);

export const openSteps = (state: GoalState) => state.steps.filter((step) => step.status === 'open');

export function groupOf({ goal, state }: GoalRow): Group {
  if (goal.status === 'completed' || goal.status === 'archived') return 'finished';
  if (goal.status === 'paused') return 'paused';
  return state.place === 'human' || openQuestions(state).length ? 'needs' : 'progress';
}

export function statusOf({ goal, state }: GoalRow): { text: string; label?: boolean; dot?: Dot } {
  if (goal.status === 'completed') return { text: t('goals.status.completed') };
  if (goal.status === 'archived') return { text: t('goals.status.stopped') };
  if (goal.status === 'paused') return { text: t('goals.status.paused') };
  if (!goal.planner) return { text: t('goals.status.legacy') };
  if (state.place === 'human' || openQuestions(state).length)
    return { text: t('goals.status.needsAnswer'), label: true };
  const open = openSteps(state);
  if (state.place !== 'wait' || !open[0])
    return { text: t('goals.status.deciding'), dot: 'deciding' };
  const working = open.filter((step) => step.working);
  if (working.length)
    return {
      text: `${t(working.length === 1 ? 'goals.status.running1' : 'goals.status.running', { n: working.length })} · ${open[0].title}`,
      dot: 'working',
    };
  return {
    text: `${t('goals.status.waitingOn')} ${open[0].title}${open[0].note ? `: ${open[0].note}` : ''}`,
    dot: 'idle',
  };
}
