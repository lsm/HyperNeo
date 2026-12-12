import type { NeoQuestionDraft } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { applyOrKeepCard } from './human-card.ts';
import type { NeoSystemCard, NeoSystemCardCodes } from './pack-contract.ts';
import { neoStatusLine } from './status-codes.ts';

export const NEO_RULE_PROPOSAL = 'rule-proposal';
const APPLY = 'Apply these rule changes';
const KEEP = 'Keep current rules';
const RULE_PROPOSAL_EN = { 'question.ruleChange': 'Change your standing rules?{changes}' } as const;
const line = (text: string) =>
  neoStatusLine(RULE_PROPOSAL_EN, [{ code: 'question.ruleChange', params: { changes: text } }]);

export function neoRuleProposalCard(
  current: readonly string[],
  { add = [], remove = [] }: { add?: readonly string[]; remove?: readonly string[] }
): NeoQuestionDraft {
  const changes = [
    ...current.flatMap((rule, index) =>
      remove.includes(rule) ? [`\n− #${index + 1} ${rule}`] : []
    ),
    ...add.map((rule) => `\n${remove.length ? '→' : '+'} ${rule}`),
  ].join('');
  const params = { changes };
  return {
    ...applyOrKeepCard(line(params.changes).status, APPLY, KEEP),
    cause: NEO_RULE_PROPOSAL,
    subject: { params },
  };
}

export function neoRuleProposalCodes({ subject, options }: NeoSystemCard): NeoSystemCardCodes {
  return {
    ...(subject && 'params' in subject
      ? { textCodes: line(subject.params.changes).statusCodes }
      : {}),
    ...(options?.join('\n') === `${APPLY}\n${KEEP}`
      ? {
          optionCodes: [
            { code: 'question.ruleApply', params: {} },
            { code: 'question.ruleKeep', params: {} },
          ],
        }
      : {}),
  };
}
