import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import type { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { NEO_PLAN_SIGNOFF } from './todo-follow-up.ts';
import { NEO_PLAN_DESIGN_SCOPE } from './plan-design-scope.ts';
import { NEO_CODEX_SETUP } from '../drivers/codex-setup-text.ts';
import { neoDerivedId } from './derived-id.ts';
import { NEO_HOME_CONFLICT } from './home/conflict-binding.ts';
import type { NeoPack } from './pack-contract.ts';
import { isHumanWorkDecision } from './proposal.ts';
import { NEO_DESKTOP_SITE } from '../desktop/app-scope.ts';

export const NEO_GOAL_CONFIRM = 'goal-confirm';
export const NEO_BUTTON_ONLY = 'button-only';
export const NEO_CARD_BUTTON_ONLY = 'card-button-only';

const hasButtonOnlyBinding = (question: NeoQuestion) =>
  question.cause === NEO_BUTTON_ONLY ||
  question.cause === NEO_CODEX_SETUP ||
  question.cause === NEO_CARD_BUTTON_ONLY ||
  question.cause === NEO_GOAL_CONFIRM ||
  question.cause === NEO_DESKTOP_SITE ||
  question.cause === NEO_PLAN_DESIGN_SCOPE ||
  (question.cause === NEO_PLAN_SIGNOFF && !!question.subject) ||
  !!question.archive ||
  !!question.action ||
  !!question.confirm ||
  question.cause === NEO_HOME_CONFLICT ||
  question.askId === neoDerivedId(`codex-setup:${question.id}`);

export async function isNeoButtonOnlyCard(
  question: NeoQuestion,
  store: NeoAskTodoRepository,
  packs: readonly NeoPack[] = []
): Promise<boolean> {
  if (hasButtonOnlyBinding(question) || isHumanWorkDecision(question)) return true;
  if (await store.read('hasCardApprovalProposal', question.id, !!question.sessionId)) return true;
  for (const pack of packs) {
    if (await pack.buttonOnlyCard?.(question)) return true;
  }
  return false;
}
