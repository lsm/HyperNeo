import type { NeoAsk, NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef } from '../drivers/types.ts';

export function requireArchiveApproval(
  ref: WorkRef,
  question: NeoQuestion | null,
  ask: NeoAsk | null,
  callerSessionId: string | undefined
): boolean {
  return (
    !!question &&
    !ref.daemon &&
    !!callerSessionId &&
    question.state === 'answered' &&
    question.answeredBy === 'button' &&
    !question.actionsAppliedAt &&
    question.kind === 'choice' &&
    question.options?.length === 1 &&
    [question.answer].flat().join('\n') === question.options[0] &&
    !!ask &&
    ask.id === question.askId &&
    ask.sessionId === callerSessionId &&
    !!question.archive?.refs.some(
      (listed) => listed.adapter === ref.adapter && listed.id === ref.id && !listed.daemon
    )
  );
}
