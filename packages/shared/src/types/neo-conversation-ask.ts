import type { NeoPreviewReference } from './neo-preview-context.ts';
import type { SDKUserMessage } from '../sdk/sdk.d.ts';
import type { NeoReplyTo } from './neo-ask.ts';
import type { NeoInputOrigin } from './neo-message.ts';
import type { MediaDisplay } from './media-present.ts';

export const NEO_MESSAGE_STATUSES = [
  'received',
  'queued',
  'working',
  'read',
  'acknowledged',
  'answered',
  'failed',
] as const;
export type NeoConversationMessageStatus = (typeof NEO_MESSAGE_STATUSES)[number];

export interface NeoConversationAskInput {
  readonly conversationId: string;
  readonly requestId: string;
  readonly askOrigin: NeoInputOrigin;
  readonly content: SDKUserMessage['message']['content'];
  readonly replyTo?: NeoReplyTo;
  readonly previewContext?: NeoPreviewReference;
  readonly retryOf?: string;
}

export interface NeoConversationAsk extends NeoConversationAskInput {
  readonly videoAttachments?: readonly NeoPreviewReference[];
  readonly sequence: number;
  readonly createdAt: string;
  readonly delivery?: {
    readonly state: 'failed';
    readonly reason?: string;
    readonly supersededBy?: string;
  };
  readonly messageStatus?: NeoConversationMessageStatus;
}

export type NeoConversationAskAppendResult =
  | { accepted: true; created: boolean; ask: NeoConversationAsk }
  | { accepted: false; reason: 'invalid_ask' | 'ask_conflict' };

export interface NeoConversationImageRef {
  readonly type: 'image_ref';
  readonly imageId: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly thumbnail: { readonly mediaType: string; readonly data: string } | null;
}

export type NeoConversationAskPageItem = Omit<NeoConversationAsk, 'content'> &
  Partial<MediaDisplay> & {
    readonly content: ReadonlyArray<
      Exclude<NeoConversationAsk['content'], string>[number] | NeoConversationImageRef
    >;
  };
