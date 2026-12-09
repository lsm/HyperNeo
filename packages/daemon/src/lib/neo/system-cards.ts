import type { NeoQuestion, NeoStatusCode, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { NEO_HOLD, NEO_PAUSE, neoDaemonCardCodes } from './daemon-cards.ts';
import { NEO_CODEX_SETUP, codexSetupCodes } from '../drivers/codex-setup-question.ts';
import { NEO_PLAN_DESIGN_SCOPE, neoDesignScopeCodes } from './plan-design-scope.ts';
import { neoPlanSignoffCodes } from './plan-signoff-text.ts';
import { NEO_RULE_PROPOSAL, neoRuleProposalCodes } from './rule-proposal-text.ts';
import { NEO_PLAN_SIGNOFF } from './todo-follow-up.ts';

type Card = Pick<NeoQuestion, 'cause' | 'text' | 'todos' | 'options' | 'todoId'>;
type Codes = { textCodes?: NeoStatusCode[]; optionCodes?: NeoStatusCode[] };

interface NeoSystemCardKind {
  codes(card: Card, family: readonly NeoTodo[]): Codes;
}

const NEO_SYSTEM_CARDS: Readonly<Record<string, NeoSystemCardKind>> = {
  [NEO_HOLD]: { codes: neoDaemonCardCodes },
  [NEO_PAUSE]: { codes: neoDaemonCardCodes },
  [NEO_CODEX_SETUP]: { codes: codexSetupCodes },
  [NEO_PLAN_DESIGN_SCOPE]: { codes: neoDesignScopeCodes },
  [NEO_PLAN_SIGNOFF]: { codes: neoPlanSignoffCodes },
  [NEO_RULE_PROPOSAL]: { codes: neoRuleProposalCodes },
};

export const neoSystemCardKind = (cause: string | null | undefined) =>
  cause && Object.hasOwn(NEO_SYSTEM_CARDS, cause) ? NEO_SYSTEM_CARDS[cause] : null;

export const neoSystemCardCodes = (card: Card, family: readonly NeoTodo[]): Codes =>
  neoSystemCardKind(card.cause)?.codes(card, family) ?? {};
