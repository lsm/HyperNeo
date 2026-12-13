import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoQuestion, NeoTodo, NeoTodoCheck } from '@hyperneo/shared/types/neo-ask';
import type { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { neoCardPolicy } from './card-policy.ts';
import { NEO_GOAL_CONFIRM } from './button-only-card.ts';
import { hasPlanSubject, NEO_PLAN_SIGNOFF } from './todo-follow-up.ts';
import { NEO_PLAN_DESIGN_SCOPE } from './plan-design-scope.ts';
import type { NeoPack, NeoTodoCheckResult } from './pack-contract.ts';

function questionCheckTodo(
  question: NeoQuestion & { askId: string },
  todo: NeoTodo | null,
  check: NeoTodoCheck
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
    check,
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
  const observations = new Map<string, unknown>();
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
        question.cause === NEO_PLAN_SIGNOFF ||
        question.cause === NEO_GOAL_CONFIRM ||
        question.cause === NEO_PLAN_DESIGN_SCOPE
          ? { reason: null }
          : { value: question },
      'question',
      'result:retired'
    )
    .pipe(
      async (question: NeoQuestion, now: number) => {
        const result = store.inTransaction(() => {
          const decision = neoCardPolicy(packs(), { kind: 'sweep', question });
          if (decision?.kind === 'standalone') return decision;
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
        });
        if (!('verify' in result)) return result;
        const refusal = await result.verify(observations);
        return {
          reason: refusal?.retire
            ? await store.write(
                'retireCheckedQuestion',
                question,
                question.retireWhen ?? null,
                refusal.reason,
                now
              )
            : null,
        };
      },
      ['question', 'now'],
      'result:retired'
    )
    .pipe(
      (question: NeoQuestion, todo: NeoTodo | null) => question.retireWhen ?? todo?.check ?? null,
      ['question', 'todo'],
      'check'
    )
    .pipe(
      (question: NeoQuestion, todo: NeoTodo | null, check: NeoTodoCheck | null) => {
        const policy = check && packs().find((pack) => pack.id === check.pack)?.todos;
        if (!check || !policy) return null;
        return question.askId === undefined
          ? (policy.checkStandalone?.(check, question.id) ?? null)
          : policy.check(questionCheckTodo(question, todo, check), { readOnly: true });
      },
      ['question', 'todo', 'check'],
      'observed'
    )
    .pipe(passedQuestionCheck, 'observed', 'result:retired')
    .pipe(
      async (question: NeoQuestion, check: NeoTodoCheck, evidence: string, now: number) => {
        const retired = await store.write('retireCheckedQuestion', question, check, evidence, now);
        return retired ? { value: retired } : { reason: null };
      },
      ['question', 'check', 'retired', 'now'],
      'result:retired'
    )
    .endAsync('retired') as (
    question: NeoQuestion,
    todo: NeoTodo | null,
    now: number
  ) => Promise<NeoQuestion | null>;
}
