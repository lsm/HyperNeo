import { withGoalMandate, type ReadGoalMandate } from '../neo/goal-ask-link.ts';
import { generateUUID } from '@hyperneo/shared';
import type { LanguageSetting } from '@hyperneo/shared/types/settings';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { GoalRoundRepository } from '../../storage/repositories/goal-round-repository.ts';
import type { GoalStepRepository } from '../../storage/repositories/goal-step-repository.ts';
import type { Job } from '../../storage/repositories/job-queue-repository.ts';
import type { GoalRoundActWrite } from '../../storage/repositories/goal-round-worker.ts';
import type { SessionGoalRepository } from '../../storage/repositories/session-goal-repository.ts';
import { requireHumanCard } from '../neo/human-card.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { GOAL_ROUND_POLICY, goalActor } from './goal-contract.ts';
import {
  admitRoundAction,
  type GoalRoundAction,
  type GoalRoundActFacts,
  MAX_OPEN_STEPS,
  STEP_SUBMIT_FAILED,
} from './goal-round-admit.ts';
import type { GoalSink } from './goal-steps.ts';

export { GOAL_STEP_SUBMIT } from './goal-round-admit.ts';

export type GoalSinks = (id: string, settings: unknown, goalId: string) => Promise<GoalSink | null>;

const Text = z.string().min(1);
const Common = {
  roundId: Text,
  revision: z.number().int().positive().describe('The goal revision the round read in its brief.'),
  note: Text.describe('What this round saw, what it decided and why.'),
  measure: z
    .object({
      observed: Text.describe('What was observed, in the terms of the goal’s done test.'),
      verdict: z.enum(['met', 'near', 'far', 'unknown']),
      from: z
        .array(z.number().int())
        .describe('Event seqs from this goal. Only unknown may cite none.'),
    })
    .strict(),
  summary: Text.describe('The rewritten summary; fold in anything older than the recent rounds.'),
};
const StepDraft = z
  .object({
    title: Text,
    doneWhen: Text,
    instruction: Text,
    plan: z
      .boolean()
      .describe(
        'Required. True when this step writes a design or a work plan. When the goal carries out a plan written elsewhere, file a plan step first; later steps wait for it.'
      ),
  })
  .strict();
const Inputs = {
  step: z.object({ ...Common, steps: z.array(StepDraft).min(1).max(MAX_OPEN_STEPS) }).strict(),
  ask: z.object({ ...Common, question: Text }).strict(),
  wait: z
    .object({
      ...Common,
      reason: Text,
      until: z
        .number()
        .optional()
        .describe('Unix time in milliseconds, after now and at most 30 days ahead.'),
    })
    .strict(),
  complete: z.object(Common).strict(),
};
type Input = z.infer<(typeof Inputs)['step']> &
  Partial<{ question: string; reason: string; until: number }>;

const DESCRIPTIONS: Record<GoalRoundAction, string> = {
  step: `End the round by handing one or more steps to the goal’s sink; at most ${MAX_OPEN_STEPS} steps may then be open.`,
  ask: 'End the round by asking the human one short question (it becomes a Neo card titled with the goal, so the title, a colon and the question must stay within 400 characters, in the human’s language, with no internal ids); the goal waits in the human’s queue until it is answered.',
  wait: 'End the round waiting for an open step to settle or until a slow reading can change. Supply until when no step is open.',
  complete: 'End the round and the goal with a met reading backed by cited goal events.',
};

const CARRY =
  ' Carry the round’s note, the rewritten summary and the revision from goal.round.brief; goal_changed means read the brief again and decide again.';
const Result = z.discriminatedUnion('accepted', [
  z.object({ accepted: z.literal(true), roundId: z.string(), outcome: z.string() }),
  z.object({ accepted: z.literal(false), reason: z.string() }),
]);
type Rejection = { accepted: false; reason: string };
const refuse = (reason: string): { reason: Rejection } => ({ reason: { accepted: false, reason } });

export function planRoundAction(
  action: GoalRoundAction,
  input: Input,
  caller: OperationCaller,
  now: number
): GoalRoundActWrite {
  return {
    roundId: input.roundId,
    action,
    revision: input.revision,
    note: input.reason ? `${input.note}\nWaiting: ${input.reason}` : input.note,
    summary: input.summary,
    steps: (input.steps ?? []).map((step) => ({ ...step, id: generateUUID() })),
    question: input.question ? { id: generateUUID(), text: input.question } : null,
    measure: input.measure,
    until: input.until,
    by: goalActor(caller),
    sessionId: caller.sessionId ?? null,
    now,
  };
}

export function admitRoundQuestion(
  title: string,
  question: string | undefined,
  language: LanguageSetting | undefined
): string | null {
  if (question === undefined) return null;
  const card = requireHumanCard({ text: `${title}: ${question}`, kind: 'reply' }, language);
  return 'reason' in card ? card.reason.reason : null;
}

export function createGoalRoundActions({
  rounds,
  goals,
  withCommittedHomeDocument,
  changed,
  language = () => undefined,
}: {
  readonly withCommittedHomeDocument?: ReadGoalMandate;
  readonly goals: SessionGoalRepository;
  readonly rounds: GoalRoundRepository;
  readonly steps: GoalStepRepository;
  readonly changed: (goalId: string, outcome: GoalRoundAction) => Promise<void>;
  readonly language?: () => LanguageSetting | undefined;
}) {
  const act = (pipeline: PipelineAPI, action: GoalRoundAction) =>
    pipeline
      .input(['input', 'caller'])
      .pipe((input: Input) => rounds.actFacts(input.roundId, action, input.until), 'input', 'facts')
      .pipe(
        (facts: GoalRoundActFacts, input: Input, caller: OperationCaller) => {
          const reason = admitRoundAction(facts, {
            action,
            revision: input.revision,
            steps: input.steps?.length ?? 0,
            measure: input.measure,
            until: input.until,
            now: Date.now(),
            sessionId: caller.sessionId ?? null,
          });
          return reason ? refuse(reason) : { value: input };
        },
        ['facts', 'input', 'caller'],
        'result:outcome'
      )
      .pipe(
        (input: Input, facts: GoalRoundActFacts) => {
          const reason = admitRoundQuestion(facts.goal!.title, input.question, language());
          return reason ? refuse(reason) : { value: input };
        },
        ['outcome', 'facts'],
        'result:outcome'
      )
      .pipe(
        (input: Input, caller: OperationCaller) =>
          planRoundAction(action, input, caller, Date.now()),
        ['outcome', 'caller'],
        'plan'
      )
      .pipe(
        async (plan: GoalRoundActWrite, facts: GoalRoundActFacts) => {
          const goal = action === 'step' ? goals.get(facts.goal!.id) : null;
          const reason = await withGoalMandate(goal, withCommittedHomeDocument, (saved) =>
            rounds.act({ ...plan, saved })
          );
          if (reason) return { accepted: false as const, reason };
          await changed(facts.goal!.id, action);
          return { accepted: true as const, roundId: plan.roundId, outcome: action };
        },
        ['plan', 'facts'],
        'outcome'
      )
      .endAsync('outcome');

  const step = act(superpipe({})('goal.round.step') as PipelineAPI, 'step');
  const ask = act(superpipe({})('goal.round.ask') as PipelineAPI, 'ask');
  const wait = act(superpipe({})('goal.round.wait') as PipelineAPI, 'wait');
  const complete = act(superpipe({})('goal.round.complete') as PipelineAPI, 'complete');

  type Run = (input: unknown, caller: OperationCaller) => Promise<unknown>;
  return [
    defineOperation({
      name: 'goal.round.step',
      description: `${DESCRIPTIONS.step}${CARRY}`,
      policy: GOAL_ROUND_POLICY,
      inputSchema: Inputs.step,
      resultSchema: Result,
      execute: async (input, caller) => (step as Run)(input, caller) as never,
    }),
    defineOperation({
      name: 'goal.round.ask',
      description: `${DESCRIPTIONS.ask}${CARRY}`,
      policy: GOAL_ROUND_POLICY,
      inputSchema: Inputs.ask,
      resultSchema: Result,
      execute: async (input, caller) => (ask as Run)(input, caller) as never,
    }),
    defineOperation({
      name: 'goal.round.wait',
      description: `${DESCRIPTIONS.wait}${CARRY}`,
      policy: GOAL_ROUND_POLICY,
      inputSchema: Inputs.wait,
      resultSchema: Result,
      execute: async (input, caller) => (wait as Run)(input, caller) as never,
    }),
    defineOperation({
      name: 'goal.round.complete',
      description: `${DESCRIPTIONS.complete}${CARRY}`,
      policy: GOAL_ROUND_POLICY,
      inputSchema: Inputs.complete,
      resultSchema: Result,
      execute: async (input, caller) => (complete as Run)(input, caller) as never,
    }),
  ];
}

export async function runGoalStepSubmit(
  job: Job,
  deps: { steps: GoalStepRepository; rounds: GoalRoundRepository; sinks: GoalSinks }
) {
  const { stepId } = job.payload as { stepId: string };
  const step = await deps.steps.get(stepId);
  if (!step || step.status !== 'open' || step.sinkRef) return { skipped: true };
  const stored = await deps.rounds.sink(step.goalId);
  const sink = stored && (await deps.sinks(stored.id, stored.settings, step.goalId));
  const receipt = sink
    ? await sink.submit({
        stepId,
        goalId: step.goalId,
        title: step.title,
        doneWhen: step.doneWhen,
        instruction: step.instruction,
        plan: step.plan,
      })
    : {
        reason: `no_sink: the goal has no ${stored ? `sink ${stored.id}` : 'sink'} to take steps.`,
      };
  const saved = await deps.steps.applyReceipt(stepId, receipt, Date.now());
  return { stepId, status: saved?.status ?? null, sinkRef: saved?.sinkRef ?? null };
}

export async function settleDeadGoalStepSubmit(job: Job, steps: GoalStepRepository) {
  const { stepId } = job.payload as { stepId: string };
  const reason = `${STEP_SUBMIT_FAILED}${job.error ?? 'unknown error'}`;
  await steps.applyReceipt(stepId, { reason }, Date.now());
}
