import { neoDerivedId } from './derived-id.ts';

export const cardAskId = (questionId: string) => neoDerivedId(`card-ask:${questionId}`);

export function requireCardAskSession(
  sessionId: string | null | undefined
): { value: string } | { reason: { ok: false; reason: string } } {
  return sessionId
    ? { value: sessionId }
    : { reason: { ok: false, reason: 'no_session: no Neo session can own this card.' } };
}
