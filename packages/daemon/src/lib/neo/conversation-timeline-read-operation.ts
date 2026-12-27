import type { NeoConversationTimelinePage } from '@hyperneo/shared/types/neo-conversation-timeline';
import { isWorkerAdapter } from '@hyperneo/shared/types/worker-identity';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoConversationReader } from '../../storage/repositories/neo-conversation-reader.ts';
import { NeoTimelineReadInput } from '../../storage/repositories/neo-timeline-page.ts';
import { emitStructuredLogEvent } from '../logger.ts';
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

export class TimelineLookups {
  private readonly started = performance.now();
  private readonly groups = new Map<
    string,
    { adapter: string; operation: string; count: number; maxMs: number }
  >();

  record(operation: string, name: string | undefined, started: number) {
    const adapter = name === undefined ? 'all' : isWorkerAdapter(name) ? name : 'unknown';
    const key = operation + ':' + adapter;
    const group = this.groups.get(key) ?? { adapter, operation, count: 0, maxMs: 0 };
    group.count++;
    group.maxMs = Math.max(group.maxMs, Math.round(performance.now() - started));
    this.groups.set(key, group);
  }

  finish() {
    const elapsed = performance.now() - this.started;
    if (elapsed <= 1_000) return;
    emitStructuredLogEvent({
      level: 'warn',
      source: 'logger',
      module: 'hyperneo:daemon:neo',
      args: ['neo.conversation.timeline.read slow'],
      metadata: { elapsedMs: Math.round(elapsed), lookups: [...this.groups.values()] },
    });
  }
}

export function createNeoTimelineReadOperation(
  ledger: NeoConversationReader,
  presentPublications: (
    items: NeoPublication[],
    lookups: TimelineLookups
  ) => Promise<NeoPublication[]>
) {
  type Input = z.infer<typeof NeoTimelineReadInput>;
  const read = (superpipe({})('neo.conversation.timeline.read') as PipelineAPI)
    .input(['input', 'caller', 'lookups'])
    .pipe(
      (input: Input, caller: OperationCaller) => ledger.readTimeline(input, caller),
      ['input', 'caller'],
      'storedPage'
    )
    .pipe(
      async (
        page: NeoConversationTimelinePage,
        lookups: TimelineLookups
      ): Promise<NeoConversationTimelinePage> => {
        const publications = await presentPublications(
          page.rows.flatMap((row) => (row.kind === 'publication' ? [row.publication] : [])),
          lookups
        );
        const byId = new Map(
          publications.map((publication) => [publication.publicationId, publication])
        );
        return {
          ...page,
          rows: page.rows.map((row) =>
            row.kind === 'publication'
              ? { ...row, publication: byId.get(row.publication.publicationId) ?? row.publication }
              : row
          ),
        };
      },
      ['storedPage', 'lookups'],
      'page'
    )
    .endAsync('page') as (
    input: Input,
    caller: OperationCaller,
    lookups: TimelineLookups
  ) => Promise<NeoConversationTimelinePage>;
  return defineOperation({
    name: 'neo.conversation.timeline.read',
    description: 'Read one ordered page of Neo messages and answered cards for the human.',
    policy: { safetyClass: 'read', caller: 'local_user' },
    inputSchema: NeoTimelineReadInput,
    resultSchema,
    execute: async (input, caller) => {
      const lookups = new TimelineLookups();
      try {
        return await read(input, caller, lookups);
      } finally {
        lookups.finish();
      }
    },
  });
}
