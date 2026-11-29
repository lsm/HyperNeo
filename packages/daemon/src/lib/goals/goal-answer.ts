import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type {
  GoalQuestion,
  GoalRoundRepository,
} from '../../storage/repositories/goal-round-repository.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { GOAL_WRITE_POLICY, goalActor } from './goal-contract.ts';

const Input = z
  .object({ goalId: z.string().min(1), questionId: z.string().min(1), answer: z.string().min(1) })
  .strict();
type Input = z.infer<typeof Input>;

const ANSWERED = 'already_answered: this question was answered already.';

export function admitAnswer(question: GoalQuestion | null, goalId: string): string | null {
  if (!question || question.goalId !== goalId) return 'not_found: no such question on this goal.';
  return question.answeredAt === null ? null : ANSWERED;
}

export function createGoalAnswerOperation({
  rounds,
  answered,
}: {
  readonly rounds: GoalRoundRepository;
  readonly answered: (questionId: string) => Promise<void>;
}) {
  const answer = (superpipe({})('goal.answer') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe((input: Input) => rounds.question(input.questionId), 'input', 'question')
    .pipe(
      (question: GoalQuestion | null, input: Input) => {
        const reason = admitAnswer(question, input.goalId);
        return reason ? { reason: { accepted: false, reason } } : { value: question! };
      },
      ['question', 'input'],
      'result:outcome'
    )
    .pipe(
      async (question: GoalQuestion, input: Input, caller: OperationCaller) => {
        if (!(await rounds.answer(question, input.answer, goalActor(caller), Date.now())))
          return { accepted: false as const, reason: ANSWERED };
        await answered(question.id);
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
