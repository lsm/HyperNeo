import type {
  NeoQuestion,
  NeoQuestionAnswer,
  NeoStatusCode,
  NeoTodo,
} from '@hyperneo/shared/types/neo-ask';
import type { NeoTodoPatch } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { neoStatusLine } from './status-codes.ts';

export const NEO_PLAN_DESIGN_SCOPE = 'plan-design-scope';
const OPTION = 'Stop at the design';
const TEXT_CODE = 'question.designScope';
const OPTION_CODE = 'question.designScopeStop';
const DESIGN_SCOPE_EN = {
  [TEXT_CODE]:
    'Stop plan "{plan}" at its design? Its implementation will no longer be required, and no build step has to follow.',
} as const;

const line = (plan: Pick<NeoTodo, 'title'>) =>
  neoStatusLine(DESIGN_SCOPE_EN, [{ code: TEXT_CODE, params: { plan: plan.title } }]);

export function neoDesignScopeCard(plan: Pick<NeoTodo, 'title'>) {
  return { text: line(plan).status, options: [OPTION] };
}

export function neoDesignScopeCodes(
  question: Pick<NeoQuestion, 'cause' | 'text' | 'options' | 'todoId'>,
  family: readonly Pick<NeoTodo, 'id' | 'title'>[]
): { textCodes?: NeoStatusCode[]; optionCodes?: NeoStatusCode[] } {
  if (question.cause !== NEO_PLAN_DESIGN_SCOPE) return {};
  const plan = family.find((todo) => todo.id === question.todoId);
  const text = plan ? line(plan) : null;
  return {
    ...(text?.status === question.text ? { textCodes: text.statusCodes } : {}),
    ...(question.options?.join('\n') === OPTION
      ? { optionCodes: [{ code: OPTION_CODE, params: {} }] }
      : {}),
  };
}

export function planNeoDesignScopeAnswer<T extends NeoTodo>(
  question: Pick<NeoQuestion, 'cause' | 'todoId'>,
  family: readonly T[],
  answer: NeoQuestionAnswer,
  by: 'button' | 'chat'
): { todo: T; patch: NeoTodoPatch }[] {
  if (question.cause !== NEO_PLAN_DESIGN_SCOPE || by !== 'button') return [];
  const picked = [answer].flat();
  const plan = family.find((todo) => todo.id === question.todoId);
  return picked.length === 1 &&
    picked[0] === OPTION &&
    plan?.plan &&
    plan.state !== 'removed' &&
    plan.deliveryScope !== 'design'
    ? [{ todo: plan, patch: { deliveryScope: 'design' } }]
    : [];
}
