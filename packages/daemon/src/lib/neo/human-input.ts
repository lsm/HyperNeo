import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoConversationAskRepository } from '../../storage/repositories/neo-conversation-ask-repository.ts';
import type { SendStatus } from '../../storage/repositories/sdk-message-admission.ts';
import type { NeoRepository } from '../../storage/repositories/neo-repository.ts';
import type { SDKMessageRepository } from '../../storage/repositories/sdk-message-repository.ts';

type Reads = {
  repo: Pick<NeoRepository, 'conversationId' | 'defaultBinding'>;
  asks: Pick<NeoConversationAskRepository, 'find'>;
  db: { getSDKMessageRepo(): Pick<SDKMessageRepository, 'getMessageByStatusAndUuid'> };
};

export const QUEUED_OR_RECEIVED: readonly SendStatus[] = [
  'consumed',
  'deferred',
  'enqueued',
  'submitted',
];

export function receivedNeoHumanInput(
  reads: Reads,
  sessionId: string,
  messageId: string,
  statuses: readonly SendStatus[] = ['consumed']
): NeoConversationAsk | null {
  const conversationId = reads.repo.conversationId();
  if (!conversationId || reads.repo.defaultBinding()?.sessionId !== sessionId) return null;
  const ask = reads.asks.find(conversationId, messageId);
  const messages = reads.db.getSDKMessageRepo();
  const prompt = statuses
    .map((status) => messages.getMessageByStatusAndUuid(sessionId, status, messageId))
    .find((message) => message !== null);
  return ask?.askOrigin.sessionId === sessionId &&
    ask.askOrigin.messageId === messageId &&
    prompt?.type === 'user' &&
    prompt.session_id === sessionId &&
    prompt.uuid === messageId &&
    'inputKind' in prompt &&
    prompt.inputKind === 'human'
    ? ask
    : null;
}
