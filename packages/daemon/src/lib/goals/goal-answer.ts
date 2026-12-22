import type { SessionGoal } from '@hyperneo/shared/types/session-goal';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type {
  GoalQuestion,
  GoalRoundRepository,
} from '../../storage/repositories/goal-round-repository.ts';
import type { SessionGoalRepository } from '../../storage/repositories/session-goal-repository.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { GOAL_WRITE_POLICY, goalActor } from './goal-contract.ts';

const Input = z
  .object({
    goalId: z.string().min(1),
    questionId: z.string().min(1),
    answer: z.string().min(1),
    answeredBy: z.enum(['button', 'chat']).optional(),
  })
  .strict();
type Input = z.infer<typeof Input>;

const ANSWERED = 'already_answered: this question was answered already.';

function admitAnswer(
  question: GoalQuestion | null,
  goal: SessionGoal | null,
  { goalId, answer, answeredBy }: Input,
  caller: OperationCaller
): string | null {
  if (!question || !goal || question.goalId !== goalId)
    return 'not_found: no such question on this goal.';
  if (goal.status === 'completed' || goal.status === 'archived')
    return 'goal_finished: this goal is completed or stopped; resume it to answer.';
  if (question.purpose === 'confirm') {
    if (caller.source !== 'internal' || caller.role !== 'neo' || caller.sessionId !== undefined)
      return 'card_only: confirm the reading on its Neo card.';
    if (answeredBy !== 'button') return 'button_only: use the buttons on the Neo card.';
  }
  if (question.answeredAt !== null) return ANSWERED;
  return question.purpose === 'standard' && !answer.trim()
    ? 'done_test_required: give the goal a written doneTest.'
    : null;
}

export function createGoalAnswerOperation({
  rounds,
  goals,
}: {
  readonly rounds: GoalRoundRepository;
  readonly goals: Pick<SessionGoalRepository, 'get'>;
}) {
  const answer = (superpipe({})('goal.answer') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe((input: Input) => rounds.question(input.questionId, 'answer'), 'input', 'question')
    .pipe((input: Input) => goals.get(input.goalId), 'input', 'goal')
    .pipe(
      (
        question: GoalQuestion | null,
        goal: SessionGoal | null,
        input: Input,
        caller: OperationCaller
      ) => {
        const reason = admitAnswer(question, goal, input, caller);
        return reason ? { reason: { accepted: false, reason } } : { value: question! };
      },
      ['question', 'goal', 'input', 'caller'],
      'result:outcome'
    )
    .pipe(
      async (question: GoalQuestion, input: Input, caller: OperationCaller) => {
        const answeredBy = question.purpose === 'confirm' ? input.answeredBy : undefined;
        const result = await rounds.answer(
          question,
          input.answer,
          goalActor(caller),
          Date.now(),
          answeredBy
        );
        if (result === 'standard_changed')
          return {
            accepted: false as const,
            reason:
              'standard_changed: the goal standard changed after this confirmation was requested.',
          };
        if (!result) return { accepted: false as const, reason: ANSWERED };
        return { accepted: true as const, questionId: question.id };
      },
      ['outcome', 'input', 'caller'],
      'outcome'
    )
    .endAsync('outcome');

  type Run = (input: unknown, caller: OperationCaller) => Promise<unknown>;
  return defineOperation({
    name: 'goal.answer',
    description:
      'Answer a question a goal is waiting on. The goal stays with the human until every question is answered; the last answer starts a new round.',
    policy: GOAL_WRITE_POLICY,
    inputSchema: Input,
    resultSchema: z.discriminatedUnion('accepted', [
      z.object({ accepted: z.literal(true), questionId: z.string() }),
      z.object({ accepted: z.literal(false), reason: z.string() }),
    ]),
    execute: async (input, caller) => (answer as Run)(input, caller) as never,
  });
}
