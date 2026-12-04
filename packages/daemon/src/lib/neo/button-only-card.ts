import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import type { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { neoDerivedId } from './derived-id.ts';
import { neoFolderPath } from './folder.ts';
import { homeConflictBinding } from './home/conflict-binding.ts';
import type { NeoPack } from './pack-contract.ts';
import { isHumanWorkDecision } from './proposal.ts';

export const NEO_BUTTON_ONLY = 'button-only';

const hasButtonOnlyBinding = (question: NeoQuestion, homeRoot: string) =>
  question.cause === NEO_BUTTON_ONLY ||
  isHumanWorkDecision(question) ||
  !!question.archive ||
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
