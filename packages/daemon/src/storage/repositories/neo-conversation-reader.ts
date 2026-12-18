import { z } from 'zod';
import type { NeoMessageStatusPresenter } from '../../lib/neo/message-status.ts';
import { presentNeoPreviewAsk } from '../../lib/neo/preview-context.ts';
import { isLocalUser } from '../../lib/operations/caller.ts';
import type { OperationCaller } from '../../lib/operations/registry.ts';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import type { Database } from '../sqlite-compat.ts';
import {
  type NeoConversationEntry,
  neoConversationPageReads,
} from './neo-conversation-page-worker.ts';
import { neoTimelinePageReads } from './neo-timeline-page.ts';

export const NeoConversationCursorSchema = z
  .object({
    at: z.iso.datetime(),
    role: z.enum(['human', 'neo', 'session', 'wake']),
    sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type NeoConversationCursor = z.infer<typeof NeoConversationCursorSchema>;
export const NeoConversationReadInput = z
  .object({
    conversationId: z.uuid(),
    after: NeoConversationCursorSchema.optional(),
    before: NeoConversationCursorSchema.optional(),
    limit: z.number().int().min(1).max(100).default(50),
  })
  .strict()
  .refine((input) => !input.after || !input.before);
export type NeoConversationPage = z.infer<typeof NeoConversationReadInput>;

export function neoConversationPage(entries: NeoConversationEntry[], page: NeoConversationPage) {
  return {
    items: entries,
    nextAfter: entries.at(-1)?.cursor ?? page.after ?? null,
    nextBefore: entries.at(0)?.cursor ?? page.before ?? null,
  };
}

export class NeoConversationReader {
  constructor(
    private readonly db: Database,
    private readonly presentStatus: NeoMessageStatusPresenter = (items) => [...items]
  ) {}

  async read(page: NeoConversationPage, humanView = false) {
    const items = await gatewayFor(this.db).call(
      neoConversationPageReads,
      'entries',
      page,
      humanView
    );
    const statuses = new Map(
      (
        await this.presentStatus(items.flatMap((item) => (item.role === 'human' ? [item.ask] : [])))
      ).map((ask) => [ask.requestId, ask])
    );
    return neoConversationPage(
      items.map((item) =>
        item.role === 'human' ? { ...item, ask: statuses.get(item.ask.requestId)! } : item
      ),
      page
    );
  }

  async readTimeline(
    input: Parameters<InstanceType<typeof neoTimelinePageReads.Repository>['page']>[0],
    caller: OperationCaller
  ) {
    const page = await gatewayFor(this.db).call(
      neoTimelinePageReads,
      'page',
      input,
      isLocalUser(caller)
    );
    const rows = await Promise.all(
      page.rows.map(async (row) =>
        row.kind === 'human'
          ? { ...row, ask: await presentNeoPreviewAsk(row.ask, this.db, caller) }
          : row
      )
    );
    return { ...page, rows };
  }
}
