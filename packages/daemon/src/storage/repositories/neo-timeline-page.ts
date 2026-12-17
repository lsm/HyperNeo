import type { NeoConversationTimelinePage } from '@hyperneo/shared/types/neo-conversation-timeline';
import { z } from 'zod';
import { NEO_ANSWERED_CARDS_LIMIT } from '../../lib/neo/answered-cards.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { neoRecentAnswerEligibility } from './neo-answered-card-read.ts';

type TimelineKey<Row = NeoConversationTimelinePage['rows'][number]> = Row extends {
  kind: infer Kind;
  stableId: infer Id;
}
  ? { kind: Kind; timeMs: number; stableId: Id }
  : never;
type KeyPage = Omit<NeoConversationTimelinePage, 'rows'> & { keys: TimelineKey[] };

const rank = { human: 0, publication: 1, answer: 5 } as const;
const cursorSchema = z.tuple([
  z.uuid(),
  z
    .number()
    .int()
    .min(Date.parse('0000-01-01T00:00:00.000Z'))
    .max(Date.parse('9999-12-31T23:59:59.999Z')),
  z.enum(['human', 'publication', 'answer']),
  z.union([z.number().int().positive(), z.string().min(1)]),
]);
const inputSchema = z
  .strictObject({
    conversationId: z.uuid(),
    cursor: z.base64url().optional(),
    direction: z.enum(['older', 'forward']).default('older'),
    limit: z.number().int().min(1).max(100).default(20),
  })
  .refine((input) => input.direction !== 'forward' || input.cursor !== undefined);

function decodeCursor(encoded: string, conversationId: string) {
  const [id, timeMs, kind, stableId] = cursorSchema.parse(
    JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  );
  if (id !== conversationId || (kind === 'answer') !== (typeof stableId === 'string'))
    throw new Error('Invalid timeline cursor');
  return { timeMs, kind, stableId };
}

function cursorCondition(
  kind: TimelineKey['kind'],
  cursor: ReturnType<typeof decodeCursor> | null,
  forward: boolean
) {
  if (!cursor) return 'TRUE';
  const op = forward ? '>' : '<';
  const time = kind === 'answer' ? 'answered_at' : 'created_at';
  const bound = kind === 'answer' ? '?4' : '?3';
  if (kind === cursor.kind) {
    const id = kind === 'answer' ? 'id COLLATE BINARY' : 'sequence';
    return `(${time}, ${id}) ${op} (${bound}, ?5)`;
  }
  const includeTie = forward ? rank[kind] > rank[cursor.kind] : rank[kind] < rank[cursor.kind];
  return `${time} ${op}${includeTie ? '=' : ''} ${bound}`;
}

class NeoTimelinePageReads {
  constructor(private readonly db: Database) {}

  keys(input: z.input<typeof inputSchema>): KeyPage {
    const { conversationId, cursor: encoded, direction, limit } = inputSchema.parse(input);
    const cursor = encoded ? decodeCursor(encoded, conversationId) : null;
    const forward = direction === 'forward';
    const order = forward ? 'ASC' : 'DESC';
    const messages = (
      table: 'neo_conversation_asks' | 'neo_publications',
      kind: 'human' | 'publication'
    ) =>
      `SELECT '${kind}' AS kind, ${rank[kind]} AS rank,
          CAST(round(unixepoch(created_at, 'subsec') * 1000) AS INTEGER) AS timeMs, sequence AS stableId
        FROM (SELECT created_at, sequence FROM ${table}
          WHERE conversation_id = (SELECT id FROM current_conversation)
            AND ${cursorCondition(kind, cursor, forward)}
          ORDER BY created_at ${order}, sequence ${order} LIMIT ?2)`;
    const keys = this.db
      .prepare(`WITH current_conversation AS MATERIALIZED (
        SELECT id FROM neo_conversation WHERE singleton = 1 AND id = ?1
      ), recent_answers AS MATERIALIZED (
        SELECT q.answered_at, q.id FROM neo_questions q
        WHERE EXISTS (SELECT 1 FROM current_conversation)
          AND ${neoRecentAnswerEligibility("'neo:' || ?1")}
        ORDER BY q.answered_at DESC, q.id DESC LIMIT ${NEO_ANSWERED_CARDS_LIMIT}
      )
      SELECT kind, timeMs, stableId FROM (
        ${messages('neo_conversation_asks', 'human')}
        UNION ALL
        ${messages('neo_publications', 'publication')}
        UNION ALL
        SELECT 'answer', ${rank.answer}, answered_at, id FROM (
          SELECT answered_at, id FROM recent_answers
          WHERE ${cursorCondition('answer', cursor, forward)}
          ORDER BY answered_at ${order}, id COLLATE BINARY ${order} LIMIT ?2
        )
      ) ORDER BY timeMs ${order}, rank ${order}, stableId COLLATE BINARY ${order} LIMIT ?2`)
      .all(
        conversationId,
        limit + 1,
        ...(cursor ? [new Date(cursor.timeMs).toISOString(), cursor.timeMs, cursor.stableId] : [])
      ) as TimelineKey[];

    const hasMore = keys.length > limit;
    if (hasMore) keys.pop();
    if (!forward) keys.reverse();
    const encode = (key: TimelineKey | undefined) =>
      key
        ? Buffer.from(
            JSON.stringify([conversationId, key.timeMs, key.kind, key.stableId])
          ).toString('base64url')
        : null;
    return {
      conversationId,
      keys,
      firstCursor: encode(keys[0]),
      lastCursor: encode(keys.at(-1)),
      hasMore,
    };
  }
}

export const neoTimelinePageReads = defineRepositoryOp(
  'neo.conversation.timeline.page',
  'read',
  NeoTimelinePageReads,
  ['keys']
);
