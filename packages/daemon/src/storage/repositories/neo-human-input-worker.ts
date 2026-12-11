import { frontSessionId } from '../../lib/neo/front-mode.ts';
import { QUEUED_OR_RECEIVED, receivedNeoHumanInput } from '../../lib/neo/human-input.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import type { SendStatus } from './sdk-message-admission.ts';
import { NeoConversationAskRepository } from './neo-conversation-ask-repository.ts';
import { NeoRepository } from './neo-repository.ts';
import { SDKMessageRepository } from './sdk-message-repository.ts';

export class NeoHumanInputRepository {
  private readonly repo: NeoRepository;
  private readonly asks: NeoConversationAskRepository;
  private readonly messages: SDKMessageRepository;

  constructor(db: Database) {
    this.repo = new NeoRepository(db);
    this.asks = new NeoConversationAskRepository(db);
    this.messages = new SDKMessageRepository(db);
  }

  received(sessionId: string, messageIds: readonly string[], statuses?: readonly SendStatus[]) {
    const reads = {
      repo: {
        conversationId: () => this.repo.readConversationId(),
        defaultBinding: () => this.repo.defaultBinding(),
      },
      asks: this.asks,
      db: { getSDKMessageRepo: () => this.messages },
    };
    return messageIds.map((id) => receivedNeoHumanInput(reads, sessionId, id, statuses));
  }

  repliable(sessionId: string, messageIds: readonly string[]): boolean {
    const conversation = this.repo.readConversationId();
    if (!conversation || sessionId !== frontSessionId(conversation))
      return !this.received(sessionId, messageIds, QUEUED_OR_RECEIVED).includes(null);
    return messageIds.every(
      (id) =>
        !!this.asks.find(conversation, id) &&
        this.messages.getDeliveryMessageIdsByUuids(sessionId, [id]).length > 0
    );
  }
}

export const neoHumanInputReads = defineRepositoryOp(
  'neo.humanInput',
  'read',
  NeoHumanInputRepository,
  ['received', 'repliable']
);
