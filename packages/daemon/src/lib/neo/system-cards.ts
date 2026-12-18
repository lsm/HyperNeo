import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { NEO_CODEX_SETUP, codexSetupCodes } from '../drivers/codex-setup-text.ts';
import { neoOverdueCodes, neoOverdueTold } from './attention/overdue-card.ts';
import {
  NEO_ASK_TURN_OVERDUE,
  NEO_MESSAGE_TURN_OVERDUE,
  NEO_TURN_OVERDUE,
} from './daemon-cards.ts';
import { NEO_GOAL_CONFIRM } from './button-only-card.ts';
import { NEO_GOAL_QUESTION, neoGoalQuestionCodes } from './goal-question-card.ts';
import { NEO_HOME_CONFLICT, homeConflictCodes } from './home/conflict-binding.ts';
import type {
  NeoPack,
  NeoSystemCard,
  NeoSystemCardCodes,
  NeoSystemCards,
} from './pack-contract.ts';
import { NEO_PLAN_DESIGN_SCOPE, neoDesignScopeCodes } from './plan-design-scope.ts';
import { neoPlanSignoffCodes } from './plan-signoff-text.ts';
import { NEO_MATTER_PROPOSAL, neoProposalCodes } from './proposal-text.ts';
import { NEO_SETTING_PROPOSAL, neoSettingProposalCodes } from './preference-proposal.ts';
import { NEO_RULE_PROPOSAL, neoRuleProposalCodes } from './rule-proposal-text.ts';
import { NEO_PLAN_SIGNOFF } from './todo-follow-up.ts';

const overdue = { codes: neoOverdueCodes, told: neoOverdueTold };

type CoreCard = NeoSystemCards[string] & { told?(card: NeoSystemCard): string };

const NEO_SYSTEM_CARDS: Readonly<Record<string, CoreCard>> = {
  [NEO_TURN_OVERDUE]: overdue,
  [NEO_ASK_TURN_OVERDUE]: overdue,
  [NEO_MESSAGE_TURN_OVERDUE]: overdue,
  [NEO_CODEX_SETUP]: { codes: codexSetupCodes },
  [NEO_GOAL_CONFIRM]: { codes: () => ({}) },
  [NEO_GOAL_QUESTION]: { codes: neoGoalQuestionCodes },
  [NEO_HOME_CONFLICT]: { codes: homeConflictCodes },
  [NEO_MATTER_PROPOSAL]: { codes: neoProposalCodes },
  [NEO_PLAN_DESIGN_SCOPE]: { codes: neoDesignScopeCodes },
  [NEO_PLAN_SIGNOFF]: { codes: neoPlanSignoffCodes },
  [NEO_RULE_PROPOSAL]: { codes: neoRuleProposalCodes },
  [NEO_SETTING_PROPOSAL]: { codes: neoSettingProposalCodes },
};

export const neoSystemCardTold = (card: NeoSystemCard): string | null =>
  card.cause && Object.hasOwn(NEO_SYSTEM_CARDS, card.cause)
    ? (NEO_SYSTEM_CARDS[card.cause].told?.(card) ?? null)
    : null;

type PackCards = readonly Pick<NeoPack, 'systemCards'>[];

export const neoSystemCardKind = (cause: string | null | undefined, packs: PackCards = []) =>
  cause
    ? ([NEO_SYSTEM_CARDS, ...packs.map(({ systemCards }) => systemCards ?? {})].find((cards) =>
        Object.hasOwn(cards, cause)
      )?.[cause] ?? null)
    : null;

export const neoSystemCardCodes = (
  card: NeoSystemCard,
  family: readonly Pick<NeoTodo, 'id' | 'title'>[],
  packs: PackCards = []
): NeoSystemCardCodes => neoSystemCardKind(card.cause, packs)?.codes(card, family) ?? {};
