import type { NeoConversationTimelinePage } from '@hyperneo/shared/types/neo-conversation-timeline';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoConversationReader } from '../../storage/repositories/neo-conversation-reader.ts';
import { NeoTimelineReadInput } from '../../storage/repositories/neo-timeline-page.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { NeoAnsweredCardsSchema } from './answered-cards.ts';
import { NeoConversationAskPageSchema } from './conversation-ask-read-operation.ts';
import { NeoReplyToSchema } from './conversation-ask.ts';
import { NeoStoredPublicationSchema } from './publication-read-operation.ts';

const row = z.object({ timeMs: z.number().int(), key: z.string() });
const resultSchema: z.ZodType<NeoConversationTimelinePage> = z.object({
  conversationId: z.uuid(),
  rows: z
    .array(
      z.discriminatedUnion('kind', [
        row.extend({
          kind: z.literal('human'),
          stableId: z.number().int().positive(),
          ask: NeoConversationAskPageSchema,
        }),
        row.extend({
          kind: z.literal('publication'),
          stableId: z.number().int().positive(),
          publication: NeoStoredPublicationSchema,
          sourceKey: z.string().nullable(),
          replyPreview: NeoReplyToSchema.nullable(),
        }),
        row.extend({
          kind: z.literal('answer'),
          stableId: z.string(),
          answer: NeoAnsweredCardsSchema.element,
        }),
      ])
    )
    .max(100),
  firstCursor: z.base64url().nullable(),
  lastCursor: z.base64url().nullable(),
  hasMore: z.boolean(),
});

export function createNeoTimelineReadOperation(ledger: NeoConversationReader) {
  type Input = z.infer<typeof NeoTimelineReadInput>;
  const read = (superpipe({})('neo.conversation.timeline.read') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (input: Input, caller: OperationCaller) => ledger.readTimeline(input, caller),
      ['input', 'caller'],
      'page'
    )
    .endAsync('page') as (
    input: Input,
    caller: OperationCaller
  ) => Promise<NeoConversationTimelinePage>;
  return defineOperation({
    name: 'neo.conversation.timeline.read',
    description: 'Read one ordered page of Neo messages and answered cards for the human.',
    policy: { safetyClass: 'read', caller: 'local_user' },
    inputSchema: NeoTimelineReadInput,
    resultSchema,
    execute: read,
  });
}
