import type { NeoQuestion, NeoStatusCode, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { neoStatusLine } from './status-codes.ts';

export const NEO_PLAN_SIGN = 'Sign';

const PLAN_SIGNOFF_EN = {
  'question.planSignoff': 'Sign to merge the design. The steps start after it merges.{steps}',
  'question.planSignoffDesign': 'Sign to merge the design. No implementation follows.{steps}',
  'question.planSignoffManual':
    'Sign, then merge the design pull request. The steps start after it merges.{steps}',
  'question.planSignoffManualDesign':
    'Sign, then merge the design pull request. No implementation follows.{steps}',
} as const;

type Code = keyof typeof PLAN_SIGNOFF_EN;

const code = (manual: boolean, design: boolean): Code =>
  manual
    ? design
      ? 'question.planSignoffManualDesign'
      : 'question.planSignoffManual'
    : design
      ? 'question.planSignoffDesign'
      : 'question.planSignoff';

export const neoPlanSignoffLine = (
  manual: boolean,
  design: boolean,
  steps: readonly Pick<NeoTodo, 'title'>[]
) =>
  neoStatusLine(PLAN_SIGNOFF_EN, [
    {
      code: code(manual, design),
      params: { steps: steps.map(({ title }) => '\n- ' + title).join('') },
    },
  ]);

export function neoPlanSignoffCodes(
  { subject, ...question }: Pick<NeoQuestion, 'subject' | 'todos' | 'options'>,
  family: readonly Pick<NeoTodo, 'id' | 'title'>[]
): { textCodes?: NeoStatusCode[]; optionCodes?: NeoStatusCode[] } {
  const steps = question.todos.flatMap((id) => family.filter((todo) => todo.id === id));
  return {
    ...(subject && 'revision' in subject && subject.manual !== undefined
      ? {
          textCodes: neoPlanSignoffLine(subject.manual, subject.scope === 'design', steps)
            .statusCodes,
        }
      : {}),
    ...(question.options?.join('\n') === NEO_PLAN_SIGN
      ? { optionCodes: [{ code: 'question.planSign', params: {} }] }
      : {}),
  };
}
