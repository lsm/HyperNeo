import type { NeoAnsweredCard } from './neo-answered-card.ts';
import type { NeoReplyTo } from './neo-ask.ts';
import type { NeoConversationAskPageItem } from './neo-conversation-ask.ts';
import type { NeoPublication } from './neo-publication.ts';

type TimelineRow<K, Id> = { kind: K; timeMs: number; stableId: Id; key: string };

export interface NeoConversationTimelinePage {
  conversationId: string;
  rows: (
    | (TimelineRow<'human', number> & { ask: NeoConversationAskPageItem })
    | (TimelineRow<'publication', number> & {
        publication: NeoPublication;
        replyPreview: NeoReplyTo | null;
        sourceKey: string | null;
      })
    | (TimelineRow<'answer', string> & { answer: NeoAnsweredCard })
  )[];
  firstCursor: string | null;
  lastCursor: string | null;
  hasMore: boolean;
}
