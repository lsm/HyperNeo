import type { NeoQuestionDraft } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { applyOrKeepCard } from './human-card.ts';
import type { NeoSystemCard, NeoSystemCardCodes } from './pack-contract.ts';
import { neoStatusLine } from './status-codes.ts';

export const NEO_RULE_PROPOSAL = 'rule-proposal';
const APPLY = 'Apply these rule changes';
const KEEP = 'Keep current rules';
const RULE_PROPOSAL_EN = { 'question.ruleChange': 'Change your standing rules?{changes}' } as const;
const ADD = '\n+ ';
const REMOVE = '\n− ';

const changes = (add: readonly string[], remove: readonly string[]) =>
  [...add.map((rule) => ADD + rule), ...remove.map((rule) => REMOVE + rule)].join('');

const line = (text: string) =>
  neoStatusLine(RULE_PROPOSAL_EN, [{ code: 'question.ruleChange', params: { changes: text } }]);

export function neoRuleProposalCard(edit: {
  add?: readonly string[];
  remove?: readonly string[];
}): NeoQuestionDraft {
  const params = { changes: changes(edit.add ?? [], edit.remove ?? []) };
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
