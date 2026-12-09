import type { NeoQuestion, NeoStatusCode } from '@hyperneo/shared/types/neo-ask';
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

export function neoRuleProposalCard(edit: { add?: readonly string[]; remove?: readonly string[] }) {
  return {
    text: line(changes(edit.add ?? [], edit.remove ?? [])).status,
    apply: APPLY,
    keep: KEEP,
  };
}

export function neoRuleProposalCodes(question: Pick<NeoQuestion, 'text' | 'options'>): {
  textCodes?: NeoStatusCode[];
  optionCodes?: NeoStatusCode[];
} {
  const header = line('').status;
  const coded = question.text.startsWith(header) ? line(question.text.slice(header.length)) : null;
  return {
    ...(coded && /^(\n[+−] [^\n]+)+$/.test(question.text.slice(header.length))
      ? { textCodes: coded.statusCodes }
      : {}),
    ...(question.options?.join('\n') === `${APPLY}\n${KEEP}`
      ? {
          optionCodes: [
            { code: 'question.ruleApply', params: {} },
            { code: 'question.ruleKeep', params: {} },
          ],
        }
      : {}),
  };
}
