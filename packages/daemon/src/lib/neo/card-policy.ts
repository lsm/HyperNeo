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

export function projectNeoCardActions<T extends NeoQuestion>(
  question: T,
  packs: readonly Pick<NeoPack, 'cardPolicy'>[]
): T {
  const decision = question.state === 'open' && neoCardPolicy(packs, { kind: 'discard', question });
  return decision && decision.kind === 'discard'
    ? { ...question, discardAction: decision.action }
    : question;
}
