import type {
  NeoConversationAsk,
  NeoConversationAskPageItem,
  NeoConversationImageRef,
} from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoConversationAskImageRow } from '../../storage/repositories/neo-conversation-ask-repository.ts';
import { neoImageSize } from './image-size.ts';

export function readNeoConversationPage<T extends { sequence: number }>(
  page: { conversationId: string; after: number; limit: number; before?: number },
  ledger: {
    list(conversationId: string, after: number, limit: number, before?: number): T[] | null;
  },
  kind: string
): { ok: true; conversationId: string; items: T[]; nextAfter: number } {
  const items =
    page.before === undefined
      ? ledger.list(page.conversationId, page.after, page.limit)
      : ledger.list(page.conversationId, 0, page.limit, page.before);
  if (!items) throw new Error(`Invalid admitted Neo ${kind} page`);
  return {
    ok: true,
    conversationId: page.conversationId,
    items,
    nextAfter: items.at(-1)?.sequence ?? page.after,
  };
}

export function neoConversationImageId(sequence: number, index: number): string {
  return `${sequence}:${index}`;
}

type AskBlock = Exclude<NeoConversationAsk['content'], string>[number];
type PageBlock = NeoConversationAskPageItem['content'][number];

function neoAskBlocks(item: NeoConversationAsk): AskBlock[] {
  return typeof item.content === 'string'
    ? [{ type: 'text', text: item.content }]
    : [...item.content];
}

export function presentNeoAskImageRefs(
  items: readonly NeoConversationAsk[],
  rows: readonly NeoConversationAskImageRow[]
): NeoConversationAskPageItem[] {
  const stored = new Map(rows.map((row) => [`${row.requestId}:${row.index}`, row]));
  return items.map((item) => ({
    ...item,
    content: neoAskBlocks(item).map((block: AskBlock, index: number): PageBlock => {
      if (block.type !== 'image' || block.source.type !== 'base64') return block;
      const row = stored.get(`${item.requestId}:${index}`);
      const read = row?.width && row.height ? null : neoImageSize(block.source.data);
      const ref: NeoConversationImageRef = {
        type: 'image_ref',
        imageId: neoConversationImageId(item.sequence, index),
        mediaType: block.source.media_type,
        bytes: Math.floor((block.source.data.length * 3) / 4),
        width: row?.width ?? read?.width ?? null,
        height: row?.height ?? read?.height ?? null,
        thumbnail: row?.thumbnail ?? null,
      };
      return ref;
    }),
  }));
}

export type ImageInput = { conversationId: string; imageId: string };
export type ImageFailure = {
  ok: false;
  reason: 'human_only' | 'conversation_not_found' | 'image_not_found';
};
export type ImageResult =
  | ImageFailure
  | { ok: true; imageId: string; mediaType: string; data: string };

export function readNeoConversationImage(
  input: ImageInput,
  ask: NeoConversationAsk | null
): ImageResult {
  const index = Number(input.imageId.split(':')[1]);
  const block = Array.isArray(ask?.content) ? ask.content[index] : undefined;
  return block?.type === 'image' && block.source.type === 'base64'
    ? {
        ok: true,
        imageId: input.imageId,
        mediaType: block.source.media_type,
        data: block.source.data,
      }
    : { ok: false, reason: 'image_not_found' };
}
