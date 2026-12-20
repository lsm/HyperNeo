import type { NeoQuestion, NeoStatusCode } from '@hyperneo/shared/types/neo-ask';
import { neoStatusLine } from './status-codes.ts';

export const NEO_PLAN_SIGN = 'Sign';

const PLAN_SIGNOFF_EN = {
  'question.planSignoff': 'Sign to merge the design. The steps start after it merges.{steps}',
  'question.planSignoffDesign':
    'Sign to merge the design. The matter still needs an implementation todo.{steps}',
  'question.planSignoffManual':
    'Sign, then merge the design pull request. The steps start after it merges.{steps}',
  'question.planSignoffManualDesign':
    'Sign, then merge the design pull request. The matter still needs an implementation todo.{steps}',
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

export const neoPlanSignoffLine = (manual: boolean, design: boolean) =>
  neoStatusLine(PLAN_SIGNOFF_EN, [{ code: code(manual, design), params: { steps: '' } }]);

export function neoPlanSignoffCodes({
  subject,
  options,
}: Pick<NeoQuestion, 'subject' | 'options'>): {
  textCodes?: NeoStatusCode[];
  optionCodes?: NeoStatusCode[];
} {
  return {
    ...(subject && 'revision' in subject && subject.manual !== undefined
      ? {
          textCodes: [
            ...neoPlanSignoffLine(subject.manual, subject.scope === 'design').statusCodes,
            ...(subject.review ?? []),
          ],
        }
      : {}),
    ...(options?.join('\n') === NEO_PLAN_SIGN
      ? { optionCodes: [{ code: 'question.planSign', params: {} }] }
      : {}),
  };
}
