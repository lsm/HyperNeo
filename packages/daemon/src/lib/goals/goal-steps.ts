import type { SessionGoal } from '@hyperneo/shared/types/session-goal';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type {
  GoalStep,
  GoalStepRepository,
  GoalStepStatus,
} from '../../storage/repositories/goal-step-repository.ts';
import type { SessionGoalRepository } from '../../storage/repositories/session-goal-repository.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { GOAL_READ_POLICY, GOAL_WRITE_POLICY } from './goal-contract.ts';

export interface GoalStepSubmit {
  stepId: string;
  goalId: string;
  title: string;
  doneWhen: string;
  instruction: string;
}

export type GoalSinkReceipt = { ref: string } | { held: string } | { reason: string };

export interface GoalSink {
  id: string;
  submit(step: GoalStepSubmit): Promise<GoalSinkReceipt>;
}

type Rejection = { accepted: false; reason: string };
type Gate<T> = { value: T } | { reason: Rejection };

const refuse = (reason: string): { reason: Rejection } => ({ reason: { accepted: false, reason } });

const Report = z
  .object({
    stepId: z.string().min(1),
    revision: z
      .number()
      .int()
      .positive()
      .describe('The sink’s own revision; a report at or below the stored one is ignored.'),
    working: z.boolean(),
    note: z.string().describe('Short status for the UI, e.g. "waiting for the review".'),
    outcome: z.enum(['done', 'failed', 'dropped']).optional(),
    handoff: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Required with outcome: what was done, the evidence, what changed, what was learned, what to do next.'
      ),
  })
  .strict();
const Brief = z.object({ stepId: z.string().min(1) }).strict();

const StepSchema = z.object({
  id: z.string(),
  goalId: z.string(),
  roundId: z.string().nullable(),
  title: z.string(),
  doneWhen: z.string(),
  instruction: z.string(),
  sinkRef: z.string().nullable(),
  status: z.enum(['open', 'settled']),
  working: z.boolean(),
  note: z.string(),
  outcome: z.enum(['done', 'failed', 'dropped']).nullable(),
  handoff: z.string().nullable(),
  reportRevision: z.number(),
  createdAt: z.number(),
  settledAt: z.number().nullable(),
});
const RejectionSchema = z.object({ accepted: z.literal(false), reason: z.string() });

const requireStep = (step: GoalStep | null): Gate<GoalStep> =>
  step ? { value: step } : refuse('not_found: no such goal step.');

export function admitReport(
  step: GoalStep,
  report: z.infer<typeof Report>,
  now: number
): { reason: Rejection } | { value: GoalStepStatus | null } {
  if (report.outcome && !report.handoff)
    return refuse('handoff_required: a step cannot settle without a handoff.');
  if (report.handoff && !report.outcome)
    return refuse('outcome_required: a handoff settles the step; give its outcome.');
  if (report.revision <= step.reportRevision) return { value: null };
  return {
    value: {
      status: report.outcome ? 'settled' : 'open',
      working: report.outcome ? false : report.working,
      note: report.note,
      outcome: report.outcome ?? null,
      handoff: report.handoff ?? null,
      reportRevision: report.revision,
      settledAt: report.outcome ? now : null,
    },
  };
}

export function buildBrief(goal: SessionGoal, step: GoalStep, steps: readonly GoalStep[]): string {
  const settled = steps
    .filter(
      (other) =>
        other.id !== step.id &&
        other.status === 'settled' &&
        (other.settledAt ?? 0) > step.createdAt
    )
    .sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0));
  const metrics = Object.entries(goal.metrics);
  return [
    `Goal: ${goal.title}`,
    ...(goal.description ? [goal.description] : []),
    ...(goal.doneTest ? [`Done when: ${goal.doneTest}`] : []),
    ...(metrics.length ? [`Metrics: ${JSON.stringify(Object.fromEntries(metrics))}`] : []),
    `Summary: ${goal.summary || 'none yet'}`,
    '',
    `Your step: ${step.title}`,
    step.instruction,
    `Done when: ${step.doneWhen}`,
    '',
    'Settled since this step was planned:',
    ...(settled.length
      ? settled.map((other) => `- ${other.title} (${other.outcome}): ${other.handoff}`)
      : ['- Nothing.']),
    '',
    'If this step no longer fits, settle it failed with why. End with a handoff.',
  ].join('\n');
}

export function createGoalStepOperations({
  goals,
  steps,
}: {
  readonly goals: SessionGoalRepository;
  readonly steps: GoalStepRepository;
}) {
  const report = (superpipe({})('goal.step.report') as PipelineAPI)
    .input(['input'])
    .pipe((input: z.infer<typeof Report>) => steps.get(input.stepId), 'input', 'step')
    .pipe(requireStep, 'step', 'result:outcome')
    .pipe(
      (step: GoalStep, input: z.infer<typeof Report>) => admitReport(step, input, Date.now()),
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      async (status: GoalStepStatus | null, step: GoalStep) => {
        const saved = status ? await steps.saveStatus(step.id, status) : null;
        return {
          accepted: true as const,
          applied: saved !== null,
          step: saved ?? (await steps.get(step.id))!,
        };
      },
      ['outcome', 'step'],
      'outcome'
    )
    .endAsync('outcome');

  const brief = (superpipe({})('goal.step.brief') as PipelineAPI)
    .input(['input'])
    .pipe((input: z.infer<typeof Brief>) => steps.get(input.stepId), 'input', 'step')
    .pipe(requireStep, 'step', 'result:outcome')
    .pipe((step: GoalStep) => goals.get(step.goalId), 'outcome', 'goal')
    .pipe(
      (goal: SessionGoal | null) =>
        goal ? { value: goal } : refuse('not_found: the step’s goal is gone.'),
      'goal',
      'result:outcome'
    )
    .pipe((goal: SessionGoal) => steps.listForGoal(goal.id), 'outcome', 'steps')
    .pipe(
      (goal: SessionGoal, step: GoalStep, all: GoalStep[]) => ({
        accepted: true as const,
        brief: buildBrief(goal, step, all),
      }),
      ['outcome', 'step', 'steps'],
      'outcome'
    )
    .endAsync('outcome');

  type Run = (input: unknown, caller: OperationCaller) => Promise<unknown>;
  return [
    defineOperation({
      name: 'goal.step.report',
      description:
        'Report a goal step’s full status from its sink at the sink’s revision: working, a short note, and on settle the outcome with a handoff. A report at or below the stored revision is ignored; a newer one always sets the status, so it can reopen or settle a settled step again.',
      policy: GOAL_WRITE_POLICY,
      inputSchema: Report,
      resultSchema: z.discriminatedUnion('accepted', [
        z.object({ accepted: z.literal(true), applied: z.boolean(), step: StepSchema }),
        RejectionSchema,
      ]),
      execute: async (input, caller) => (report as Run)(input, caller) as never,
    }),
    defineOperation({
      name: 'goal.step.brief',
      description:
        'Read a goal step’s brief before working on it: the goal’s aim and summary, the step and its done-when, and the steps settled since it was planned, with their handoffs.',
      policy: GOAL_READ_POLICY,
      inputSchema: Brief,
      resultSchema: z.discriminatedUnion('accepted', [
        z.object({ accepted: z.literal(true), brief: z.string() }),
        RejectionSchema,
      ]),
      execute: async (input, caller) => (brief as Run)(input, caller) as never,
    }),
  ];
}
