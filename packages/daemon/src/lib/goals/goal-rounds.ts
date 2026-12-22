import { type GoalSummary, summarizeGoal } from '@hyperneo/shared';
import type { SessionGoal } from '@hyperneo/shared/types/session-goal';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type {
  GoalEvent,
  GoalCardQuestion,
  GoalRound,
  GoalRoundRepository,
} from '../../storage/repositories/goal-round-repository.ts';
import type {
  GoalStep,
  GoalStepRepository,
} from '../../storage/repositories/goal-step-repository.ts';
import type { SessionGoalRepository } from '../../storage/repositories/session-goal-repository.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { GOAL_READ_POLICY, GOAL_ROUND_POLICY } from './goal-contract.ts';
import { placeOf } from './goal-round-admit.ts';

const RECENT_ROUNDS = 10;

function stepLine(step: GoalStep): string {
  return step.status === 'settled'
    ? `${step.title} (${step.outcome}): ${step.handoff}`
    : `${step.title}: ${step.note || (step.working ? 'working' : 'open')}`;
}

export function eventLines(events: readonly GoalEvent[], steps: readonly GoalStep[]): string[] {
  if (!events.length) return ['- Nothing.'];
  const titles = new Map(steps.map((step) => [step.id, step.title]));
  return events.map(({ seq, kind, by, detail }) => {
    if (kind === 'create') return `#${seq} Goal created by ${by}.`;
    if (kind === 'settle')
      return `#${seq} ${titles.get(String(detail.stepId)) ?? detail.stepId} (${detail.outcome}): ${detail.handoff}`;
    if (kind === 'answer')
      return `#${seq} The human answered "${detail.question}": ${detail.answer}`;
    return `#${seq} Goal ${kind === 'edit' ? 'edited' : kind} by ${by}: ${JSON.stringify(detail)}`;
  });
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
  events: readonly GoalEvent[],
  context: readonly string[] = []
): string {
  const open = steps.filter((step) => step.status === 'open');
  return [
    ...goalAimLines(goal),
    ...context,
    ...(goal.stepLimit === undefined
      ? []
      : [`Steps remaining: ${Math.max(0, goal.stepLimit - steps.length)} of ${goal.stepLimit}`]),
    `Revision: ${goal.revision}`,
    '',
    `This is round ${round.number}. Recent rounds, newest first:`,
    ...(recent.length
      ? recent.flatMap((earlier) => [
          `- Round ${earlier.number} (${earlier.outcome ?? 'running'}): ${earlier.note}`,
          ...(earlier.measure
            ? [
                `  - Reading (${earlier.measure.verdict}, from [${earlier.measure.from.join(', ')}]): ${earlier.measure.observed}`,
              ]
            : []),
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
const State = z
  .object({
    goalId: z.string().min(1),
    includeSources: z
      .boolean()
      .optional()
      .describe('Include original step reports cited by the current reading.'),
  })
  .strict();
type Rejection = { accepted: false; reason: string };
const refuse = (reason: string): { reason: Rejection } => ({ reason: { accepted: false, reason } });

export function createGoalRoundOperations({
  goals,
  rounds,
  steps,
  roundContext,
}: {
  readonly roundContext?: (goal: SessionGoal) => Promise<string[]>;
  readonly goals: SessionGoalRepository;
  readonly rounds: GoalRoundRepository;
  readonly steps: GoalStepRepository;
}) {
  const brief = (superpipe({})('goal.round.brief') as PipelineAPI)
    .input(['input', 'caller'])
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
      (goal: SessionGoal, round: GoalRound, caller: OperationCaller) =>
        caller.source !== 'mcp' ||
        (caller.sessionId &&
          (caller.sessionId === goal.ownerSessionId || caller.sessionId === round.sessionId))
          ? (roundContext?.(goal) ?? [])
          : [],
      ['outcome', 'round', 'caller'],
      'context'
    )
    .pipe(
      (
        goal: SessionGoal,
        round: GoalRound,
        recent: GoalRound[],
        all: GoalStep[],
        events: GoalEvent[],
        context: string[]
      ) => {
        if (context.length && goals.get(goal.id)?.revision !== goal.revision)
          return refuse('goal_changed: read the round brief again for the current goal.').reason;
        return {
          accepted: true as const,
          revision: goal.revision,
          brief: buildRoundBrief(goal, round, recent, all, events, context),
        };
      },
      ['outcome', 'round', 'recent', 'steps', 'events', 'context'],
      'outcome'
    )
    .endAsync('outcome');

  const state = (superpipe({})('goal.state.get') as PipelineAPI)
    .input(['input'])
    .pipe((input: z.infer<typeof State>) => goals.get(input.goalId), 'input', 'goal')
    .pipe(
      (goal: SessionGoal | null) => (goal ? { value: goal } : refuse('not_found: no such goal.')),
      'goal',
      'result:outcome'
    )
    .pipe((goal: SessionGoal) => rounds.placeFacts(goal.id), 'outcome', 'place')
    .pipe(
      (goal: SessionGoal) => rounds.before(goal.id, Number.MAX_SAFE_INTEGER, RECENT_ROUNDS),
      'outcome',
      'recent'
    )
    .pipe((goal: SessionGoal) => steps.listForGoal(goal.id), 'outcome', 'steps')
    .pipe(
      (goal: SessionGoal, recent: GoalRound[]) =>
        rounds.questionsSince(goal.id, recent.at(-1)?.startedAt ?? Number.MAX_SAFE_INTEGER),
      ['outcome', 'recent'],
      'questions'
    )
    .pipe(
      (
        goal: SessionGoal,
        placement: Awaited<ReturnType<GoalRoundRepository['placeFacts']>>,
        rounds: GoalRound[],
        steps: GoalStep[],
        cards: GoalCardQuestion[]
      ) => {
        const now = Date.now();
        const place = placement ? placeOf(placement.facts, now) : null;
        const actionableCardIds = new Set<string>();
        const questions = cards.map(({ actionable, ...question }) => {
          if (actionable && question.cardId) actionableCardIds.add(question.cardId);
          return question;
        });
        return {
          accepted: true as const,
          place,
          questions,
          rounds,
          steps,
          summary: summarizeGoal({ goal, place, rounds, steps, questions, actionableCardIds, now }),
        };
      },
      ['outcome', 'place', 'recent', 'steps', 'questions'],
      'outcome'
    )
    .pipe(
      async (state: { summary: GoalSummary }, input: z.infer<typeof State>) => {
        const { reading } = state.summary;
        if (!input.includeSources || !reading) return state;
        const sources = reading.from.length
          ? await rounds.readingSources(input.goalId, reading.from)
          : [];
        return { ...state, summary: { ...state.summary, reading: { ...reading, sources } } };
      },
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome');

  type Run = (input: unknown, caller: OperationCaller) => Promise<unknown>;
  return [
    defineOperation({
      name: 'goal.round.brief',
      description:
        'Read a goal round’s brief: the aim, the summary, the last ten rounds with the steps they started, the open steps, and every goal event since the previous round began. revision is the goal revision the round’s action must carry.',
      policy: GOAL_ROUND_POLICY,
      inputSchema: Brief,
      resultSchema: z.discriminatedUnion('accepted', [
        z.object({ accepted: z.literal(true), revision: z.number(), brief: z.string() }),
        z.object({ accepted: z.literal(false), reason: z.string() }),
      ]),
      execute: async (input, caller) => (brief as Run)(input, caller) as never,
    }),
    defineOperation({
      name: 'goal.state.get',
      description:
        'Read the next action and latest applicable reading, where a goal is (human, thinking, think or wait), its open questions and the ones answered during its last ten rounds, each with the id of its current Neo card, those rounds newest first, and its steps.',
      policy: GOAL_READ_POLICY,
      inputSchema: State,
      resultSchema: z.discriminatedUnion('accepted', [
        z.object({
          accepted: z.literal(true),
          place: z.enum(['human', 'thinking', 'think', 'wait']).nullable(),
          summary: z.object({
            next: z.record(z.string(), z.unknown()),
            reading: z.record(z.string(), z.unknown()).nullable(),
          }),
          questions: z.array(z.record(z.string(), z.unknown())),
          rounds: z.array(z.record(z.string(), z.unknown())),
          steps: z.array(z.record(z.string(), z.unknown())),
        }),
        z.object({ accepted: z.literal(false), reason: z.string() }),
      ]),
      execute: async (input, caller) => (state as Run)(input, caller) as never,
    }),
  ];
}
