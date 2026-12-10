import type { NeoReplyTo } from '@hyperneo/shared/types/neo-ask';
import { stagedVideoProjection } from '../../lib/neo/staged-video-projection.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoConversationAskRepository } from './neo-conversation-ask-repository.ts';
import { NeoPublicationRepository } from './neo-publication-repository.ts';

class NeoIntakeLookupRepository {
  constructor(private readonly db: Database) {}

  lookup(conversationId: string, requestId: string, replyTo?: NeoReplyTo) {
    const asks = new NeoConversationAskRepository(this.db);
    const stored = asks.find(conversationId, requestId);
    if (stored || replyTo?.kind !== 'message') return { stored, publication: null, quoted: null };
    const quoted = asks.find(conversationId, replyTo.id);
    return {
      stored,
      publication: new NeoPublicationRepository(this.db).get(conversationId, replyTo.id),
      quoted: quoted ? stagedVideoProjection(this.db, asks)(quoted) : null,
    };
  }
}

export const neoIntakeLookupReads = defineRepositoryOp(
  'neo.intake.lookup',
  'read',
  NeoIntakeLookupRepository,
  ['lookup']
);
