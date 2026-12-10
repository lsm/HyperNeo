import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { neoCardPolicy } from './card-policy.ts';
import { NEO_GOAL_CONFIRM } from './button-only-card.ts';
import { hasPlanSubject, NEO_PLAN_SIGNOFF } from './todo-follow-up.ts';
import { NEO_PLAN_DESIGN_SCOPE } from './plan-design-scope.ts';
import type { NeoPack, NeoTodoCheckResult } from './pack-contract.ts';

export function questionCheckTodo(
  question: NeoQuestion & { askId: string },
  todo: NeoTodo | null
): NeoTodo {
  return {
    id: question.id,
    askId: question.askId,
    title: question.text,
    position: 0,
    doneWhen: '',
    instruction: null,
    named: null,
    state: 'todo',
    reason: null,
    blockedReason: null,
    nextAction: null,
    blockedBy: null,
    priority: 'normal',
    dependsOn: null,
    replacedBy: null,
    addedAfterStart: false,
    approvedAt: null,
    approvalQuestionId: null,
    report: null,
    evidence: null,
    createdAt: question.createdAt,
    updatedAt: question.createdAt,
    startedAt: null,
    finishedAt: null,
    ...todo,
    check: question.retireWhen ?? todo?.check ?? null,
  };
}

export function passedQuestionCheck(result: NeoTodoCheckResult | null) {
  return result?.done && !result.failed && result.evidence?.trim()
    ? { value: result.evidence }
    : { reason: null };
}

export function createQuestionRetirement(
  store: NeoAskTodoRepository,
  packs: () => readonly NeoPack[]
) {
  return (superpipe({})('neo.question.retire-when') as PipelineAPI)
    .input(['question', 'todo', 'now'])
    .pipe(
      (question: NeoQuestion, now: number) => {
        if (!hasPlanSubject(question)) return { value: question };
        store.inTransaction(() => store.prunePlanSignoff(question, now));
        return { reason: null };
      },
      ['question', 'now'],
      'result:retired'
    )
    .pipe(
      (question: NeoQuestion) =>
        question.askId === undefined ||
        question.cause === NEO_PLAN_SIGNOFF ||
        question.cause === NEO_GOAL_CONFIRM ||
        question.cause === NEO_PLAN_DESIGN_SCOPE
          ? { reason: null }
          : { value: question },
      'question',
      'result:retired'
    )
    .pipe(
      (question: NeoQuestion, now: number) =>
        store.inTransaction(() => {
          const decision = neoCardPolicy(packs(), { kind: 'sweep', question });
          return decision?.kind === 'reject' && decision.retire
            ? {
                reason: store.retireCheckedQuestion(
                  question,
                  question.retireWhen ?? null,
                  decision.reason,
                  now
                ),
              }
            : { value: question };
        }),
      ['question', 'now'],
      'result:retired'
    )
    .pipe(questionCheckTodo, ['question', 'todo'], 'checked')
    .pipe(
      (todo: NeoTodo) =>
        packs()
          .find((pack) => pack.id === todo.check?.pack)
          ?.todos?.check(todo, { readOnly: true }) ?? null,
      'checked',
      'observed'
    )
    .pipe(passedQuestionCheck, 'observed', 'result:retired')
    .pipe(
      async (question: NeoQuestion, todo: NeoTodo, evidence: string, now: number) => {
        const retired = await store.write(
          'retireCheckedQuestion',
          question,
          todo.check,
          evidence,
          now
        );
        return retired ? { value: retired } : { reason: null };
      },
      ['question', 'checked', 'retired', 'now'],
      'result:retired'
    )
    .endAsync('retired') as (
    question: NeoQuestion,
    todo: NeoTodo | null,
    now: number
  ) => Promise<NeoQuestion | null>;
}
