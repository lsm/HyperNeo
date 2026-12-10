import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import {
  presentNeoAskImageRefs,
  readNeoConversationImage,
} from '../../lib/neo/conversation-ask-read-operation.ts';
import { readNeoConversationPage } from '../../lib/neo/publication-read-operation.ts';
import { stagedVideoProjection } from '../../lib/neo/staged-video-projection.ts';
import { NeoConversationAskRepository } from './neo-conversation-ask-repository.ts';

type Page = Parameters<typeof readNeoConversationPage>[0];
type Include = { imageRefs: boolean; videos: boolean };

class NeoConversationAskPageReads {
  constructor(private readonly db: Database) {}

  page(page: Page, include: Include) {
    const ledger = new NeoConversationAskRepository(this.db);
    const result = readNeoConversationPage(page, ledger, 'ask');
    const items = include.imageRefs
      ? presentNeoAskImageRefs(
          result.items,
          ledger.images(
            page.conversationId,
            result.items.map((item) => item.requestId)
          )
        )
      : result.items;
    return {
      ...result,
      items: include.videos
        ? items.map(stagedVideoProjection(this.db, ledger, result.items))
        : items,
    };
  }

  image(input: Parameters<typeof readNeoConversationImage>[0]) {
    return readNeoConversationImage(
      input,
      new NeoConversationAskRepository(this.db).findBySequence(
        input.conversationId,
        Number(input.imageId.split(':')[0])
      )
    );
  }
}

export const neoConversationAskPageReads = defineRepositoryOp(
  'neo.conversation.ask.page',
  'read',
  NeoConversationAskPageReads,
  ['page', 'image']
);
