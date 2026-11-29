import type { SessionGoal } from '@hyperneo/shared/types/session-goal';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type {
  GoalEvent,
  GoalRound,
  GoalRoundRepository,
} from '../../storage/repositories/goal-round-repository.ts';
import type {
  GoalStep,
  GoalStepRepository,
} from '../../storage/repositories/goal-step-repository.ts';
import type { SessionGoalRepository } from '../../storage/repositories/session-goal-repository.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { GOAL_READ_POLICY } from './goal-contract.ts';

export type GoalPlace = 'human' | 'thinking' | 'think' | 'wait';

export interface GoalPlaceFacts {
  status: SessionGoal['status'];
  unansweredQuestions: number;
  running: boolean;
  lastCursor: number | null;
  lastSeq: number;
  openSteps: number;
}

const RECENT_ROUNDS = 10;

/** @public */
export function placeOf(facts: GoalPlaceFacts): GoalPlace | null {
  if (facts.status !== 'active') return null;
  if (facts.unansweredQuestions > 0) return 'human';
  if (facts.running) return 'thinking';
  return facts.lastSeq > (facts.lastCursor ?? 0) || facts.openSteps === 0 ? 'think' : 'wait';
}

function stepLine(step: GoalStep): string {
  return step.status === 'settled'
    ? `${step.title} (${step.outcome}): ${step.handoff}`
    : `${step.title}: ${step.note || (step.working ? 'working' : 'open')}`;
}

export function eventLines(events: readonly GoalEvent[], steps: readonly GoalStep[]): string[] {
  if (!events.length) return ['- Nothing.'];
  const titles = new Map(steps.map((step) => [step.id, step.title]));
  return events.map(({ kind, by, detail }) =>
    kind === 'settle'
      ? `- ${titles.get(String(detail.stepId)) ?? detail.stepId} (${detail.outcome}): ${detail.handoff}`
      : `- Goal ${kind === 'edit' ? 'edited' : kind} by ${by}: ${JSON.stringify(detail)}`
  );
}

export function goalAimLines(goal: SessionGoal): string[] {
  const metrics = Object.entries(goal.metrics);
  return [
    `Goal: ${goal.title}`,
    ...(goal.description ? [goal.description] : []),
    ...(goal.doneTest ? [`Done when: ${goal.doneTest}`] : []),
    ...(metrics.length ? [`Metrics: ${JSON.stringify(Object.fromEntries(metrics))}`] : []),
    `Summary: ${goal.summary || 'none yet'}`,
  ];
}

export function buildRoundBrief(
  goal: SessionGoal,
  round: GoalRound,
  recent: readonly GoalRound[],
  steps: readonly GoalStep[],
  events: readonly GoalEvent[]
): string {
  const open = steps.filter((step) => step.status === 'open');
  return [
    ...goalAimLines(goal),
    `Revision: ${goal.revision}`,
    '',
    `This is round ${round.number}. Recent rounds, newest first:`,
    ...(recent.length
      ? recent.flatMap((earlier) => [
          `- Round ${earlier.number} (${earlier.outcome ?? 'running'}): ${earlier.note}`,
          ...steps
            .filter((step) => step.roundId === earlier.id)
            .map((step) => `  - ${stepLine(step)}`),
        ])
      : ['- No earlier rounds.']),
    '',
    'Open steps:',
    ...(open.length ? open.map((step) => `- ${stepLine(step)}`) : ['- None.']),
    '',
    recent[0] ? `Changed since round ${recent[0].number} began:` : 'Changed since the goal began:',
    ...eventLines(events, steps),
  ].join('\n');
}

const Brief = z.object({ roundId: z.string().min(1) }).strict();
type Rejection = { accepted: false; reason: string };
const refuse = (reason: string): { reason: Rejection } => ({ reason: { accepted: false, reason } });

export function createGoalRoundOperations({
  goals,
  rounds,
  steps,
}: {
  readonly goals: SessionGoalRepository;
  readonly rounds: GoalRoundRepository;
  readonly steps: GoalStepRepository;
}) {
  const brief = (superpipe({})('goal.round.brief') as PipelineAPI)
    .input(['input'])
    .pipe((input: z.infer<typeof Brief>) => rounds.get(input.roundId), 'input', 'round')
    .pipe(
      (round: GoalRound | null) =>
        round ? { value: round } : refuse('not_found: no such goal round.'),
      'round',
      'result:outcome'
    )
    .pipe((round: GoalRound) => goals.get(round.goalId), 'outcome', 'goal')
    .pipe(
      (goal: SessionGoal | null) =>
        goal ? { value: goal } : refuse('not_found: the round’s goal is gone.'),
      'goal',
      'result:outcome'
    )
    .pipe(
      (round: GoalRound) => rounds.before(round.goalId, round.number, RECENT_ROUNDS),
      'round',
      'recent'
    )
    .pipe((goal: SessionGoal) => steps.listForGoal(goal.id), 'outcome', 'steps')
    .pipe(
      (goal: SessionGoal, recent: GoalRound[]) =>
        rounds.eventsAfter(goal.id, recent[0]?.eventCursor ?? 0),
      ['outcome', 'recent'],
      'events'
    )
    .pipe(
      (
        goal: SessionGoal,
        round: GoalRound,
        recent: GoalRound[],
        all: GoalStep[],
        events: GoalEvent[]
      ) => ({
        accepted: true as const,
        revision: goal.revision,
        brief: buildRoundBrief(goal, round, recent, all, events),
      }),
      ['outcome', 'round', 'recent', 'steps', 'events'],
      'outcome'
    )
    .endAsync('outcome');

  type Run = (input: unknown, caller: OperationCaller) => Promise<unknown>;
  return [
    defineOperation({
      name: 'goal.round.brief',
      description:
        'Read a goal round’s brief: the aim, the summary, the last ten rounds with the steps they started, the open steps, and every goal event since the previous round began. revision is the goal revision the round’s action must carry.',
      policy: GOAL_READ_POLICY,
      inputSchema: Brief,
      resultSchema: z.discriminatedUnion('accepted', [
        z.object({ accepted: z.literal(true), revision: z.number(), brief: z.string() }),
        z.object({ accepted: z.literal(false), reason: z.string() }),
      ]),
      execute: async (input, caller) => (brief as Run)(input, caller) as never,
    }),
  ];
}
