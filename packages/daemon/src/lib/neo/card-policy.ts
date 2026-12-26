import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import type { NeoCardPolicyRequest, NeoPack } from './pack-contract.ts';

export function neoCardPolicy(
  packs: readonly Pick<NeoPack, 'cardPolicy'>[],
  request: NeoCardPolicyRequest
) {
  for (const pack of packs) {
    const decision = pack.cardPolicy?.(request);
    if (decision) return decision;
  }
  return null;
}

export const HUMAN_QUESTION_DECLINE = 'The human declined to answer: ';

export function humanDismissed(card: Pick<NeoQuestion, 'state' | 'retiredReason'>) {
  return card.state === 'retired' && !!card.retiredReason?.startsWith(HUMAN_QUESTION_DECLINE);
}

export function dismissalNotice(id: string) {
  return `The human declined to answer question ${id} and dismissed the card. No decision or approval was given. Do not ask again or perform the gated action. Leave the work unresolved.`;
}

export function canDiscardNeoQuestion(question: NeoQuestion): boolean {
  return question.state === 'open';
}

export function projectNeoCardActions<T extends NeoQuestion>(question: T): T {
  return canDiscardNeoQuestion(question) ? { ...question, discardAction: true } : question;
}
