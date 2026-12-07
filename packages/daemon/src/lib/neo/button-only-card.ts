import type { NeoQuestion, NeoQuestionAnswer } from '@hyperneo/shared/types/neo-ask';
import type { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { NEO_DAEMON_CAUSES } from './daemon-cards.ts';
import { NEO_PLAN_SIGNOFF } from './todo-follow-up.ts';
import { NEO_PLAN_DESIGN_SCOPE } from './plan-design-scope.ts';
import { NEO_REMOVED_PREREQUISITE, NEO_REMOVED_PREREQUISITE_OPTIONS } from './todo-removal.ts';
import { neoDerivedId } from './derived-id.ts';
import { neoFolderPath } from './folder.ts';
import { homeConflictBinding } from './home/conflict-binding.ts';
import type { NeoPack } from './pack-contract.ts';
import { isHumanWorkDecision } from './proposal.ts';

export const NEO_GOAL_CONFIRM = 'goal-confirm';
export const NEO_BUTTON_ONLY = 'button-only';
export const NEO_CARD_BUTTON_ONLY = 'card-button-only';

const hasButtonOnlyBinding = (question: NeoQuestion, homeRoot: string) =>
  question.cause === NEO_BUTTON_ONLY ||
  question.cause === NEO_CARD_BUTTON_ONLY ||
  question.cause === NEO_GOAL_CONFIRM ||
  question.cause === NEO_PLAN_DESIGN_SCOPE ||
  (question.cause === NEO_PLAN_SIGNOFF && !!question.subject) ||
  isHumanWorkDecision(question) ||
  !!question.archive ||
  !!question.action ||
  !!question.confirm ||
  question.askId === neoDerivedId(`codex-setup:${question.id}`) ||
  !!homeConflictBinding(question, homeRoot);

export function isNeoButtonOnlyCard(
  question: NeoQuestion,
  store: NeoAskTodoRepository,
  packs: readonly NeoPack[] = []
): boolean {
  return (
    hasButtonOnlyBinding(question, neoFolderPath()) ||
    store.hasCardApprovalProposal(question.id) ||
    packs.some((pack) => pack.buttonOnlyCard?.(question))
  );
}

export function isNeoButtonOnlyAnswer(
  question: NeoQuestion,
  answer: NeoQuestionAnswer | undefined
) {
  return [answer]
    .flat()
    .some(
      (option) =>
        (option === 'Remove' && NEO_DAEMON_CAUSES.includes(question.cause ?? '')) ||
        (option === NEO_REMOVED_PREREQUISITE_OPTIONS[1] &&
          question.cause === NEO_REMOVED_PREREQUISITE)
    );
}
