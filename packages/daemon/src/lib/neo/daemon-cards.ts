import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';

export const NEO_TURN_OVERDUE = 'neo_turn_overdue';
export const NEO_ASK_TURN_OVERDUE = 'neo_ask_turn_overdue';
export const NEO_MESSAGE_TURN_OVERDUE = 'neo_message_turn_overdue';

export function neoOverdueId(
  { cause, subject }: Pick<NeoQuestion, 'cause' | 'subject'>,
  kind: string
): string | null {
  if (cause === kind) return subject && 'params' in subject ? subject.params.id : null;
  return cause?.startsWith(`${kind}:`) ? cause.slice(kind.length + 1) : null;
}

export const NEO_AUTOMATIC_RETRIES = 2;

export const neoStartRetryDue = (retries: number) => retries < NEO_AUTOMATIC_RETRIES;
