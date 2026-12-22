import type { GoalSummary } from '@hyperneo/shared';
import type { NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import type { SessionGoal } from '@hyperneo/shared/types/session-goal';
import { locale, t } from '../lib/i18n/index.ts';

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
  summary?: GoalSummary;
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

function nextOf({ state, cards }: GoalRow) {
  const next = state.summary?.next;
  if (next?.kind === 'needs_answer' && !cards.some((card) => card.id === next.cardId))
    return { kind: 'recovering' } as const;
  return next;
}

export function groupOf(row: GoalRow): Group {
  const next = nextOf(row);
  if (next) {
    if (next.kind === 'completed' || next.kind === 'stopped') return 'finished';
    if (next.kind === 'paused') return 'paused';
    return next.kind === 'needs_answer' ? 'needs' : 'progress';
  }
  const { goal } = row;
  if (goal.status === 'completed' || goal.status === 'archived') return 'finished';
  if (goal.status === 'paused') return 'paused';
  return row.cards.length ? 'needs' : 'progress';
}

export function statusOf(row: GoalRow): { text: string; label?: boolean; dot?: Dot } {
  const { goal, state } = row;
  const next = nextOf(row);
  switch (next?.kind) {
    case 'paused':
    case 'stopped':
    case 'completed':
    case 'recovering':
    case 'queued':
      return { text: t(`goals.status.${next.kind}`) };
    case 'unscheduled':
      return { text: t(goal.planner ? 'goals.status.unscheduled' : 'goals.status.legacy') };
    case 'needs_answer':
      return { text: t('goals.status.needsAnswer'), label: true };
    case 'thinking':
      return { text: t('goals.status.deciding'), dot: 'deciding' };
    case 'working':
      return {
        text: `${t(next.count === 1 ? 'goals.status.running1' : 'goals.status.running', { n: next.count })} · ${next.title}`,
        dot: 'working',
      };
    case 'waiting_step':
      return {
        text: `${t('goals.status.waitingOn')} ${next.title}${next.note ? `: ${next.note}` : ''}`,
        dot: 'idle',
      };
    case 'waiting_time':
      return {
        text: t('goals.status.nextCheck', {
          time: new Date(next.until).toLocaleString(locale.value, {
            dateStyle: 'medium',
            timeStyle: 'short',
          }),
        }),
        dot: 'idle',
      };
  }
  if (goal.status === 'completed') return { text: t('goals.status.completed') };
  if (goal.status === 'archived') return { text: t('goals.status.stopped') };
  if (goal.status === 'paused') return { text: t('goals.status.paused') };
  if (!goal.planner) return { text: t('goals.status.legacy') };
  if (row.cards.length) return { text: t('goals.status.needsAnswer'), label: true };
  if (state.place === 'human' || openQuestions(state).length)
    return { text: t('goals.status.noAction') };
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
