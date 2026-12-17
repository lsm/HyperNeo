import { neoReplyExcerpt } from '@hyperneo/shared/types/neo-ask';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoConversationTimelinePage } from '@hyperneo/shared/types/neo-conversation-timeline';
import { z } from 'zod';
import { snapshotNeoCardQuote } from '../../lib/neo/card-quote.ts';
import { neoDerivedId } from '../../lib/neo/derived-id.ts';
import { frontSessionId } from '../../lib/neo/front-mode.ts';
import { presentMessageStatuses, type Fact } from '../../lib/neo/message-status.ts';
import { decodeNeoConversationAsk } from './neo-conversation-ask-repository.ts';
import { decodeNeoPublication } from './neo-publication-repository.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { NEO_RECENT_ANSWERS } from './neo-answered-card-read.ts';

type TimelineRow = NeoConversationTimelinePage['rows'][number];
type StagedRow =
  | Omit<Extract<TimelineRow, { kind: 'answer' }>, 'answer'>
  | (Omit<Extract<TimelineRow, { kind: 'human' }>, 'ask'> & { ask: NeoConversationAsk })
  | Extract<TimelineRow, { kind: 'publication' }>;
type ProjectedFacts = {
  kind: TimelineRow['kind'];
  timeMs: number;
  stableId: string | number;
  payloadJson: string;
  createdAt: string;
  quoteText: string | null;
  sourceId: string | null;
  sourceText: string | null;
  reason: string | null;
  retryIds: string;
  replyStatus: Fact['replyStatus'] | null;
} & Pick<Fact, 'sendStatus' | 'messageDbId' | 'processing'>;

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
  kind: TimelineRow['kind'],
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

  page(input: z.input<typeof inputSchema>) {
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
    const facts = this.db
      .prepare(`WITH current_conversation AS MATERIALIZED (
        SELECT id FROM neo_conversation WHERE singleton = 1 AND id = substr(?1, 5)
      ), recent_answers AS MATERIALIZED (
        SELECT answers.answeredAt AS answered_at, answers.id
        FROM current_conversation CROSS JOIN (${NEO_RECENT_ANSWERS}) AS answers
      ), page_keys AS MATERIALIZED (SELECT * FROM (
        ${messages('neo_conversation_asks', 'human')}
        UNION ALL
        ${messages('neo_publications', 'publication')}
        UNION ALL
        SELECT 'answer', ${rank.answer}, answered_at, id FROM (
          SELECT answered_at, id FROM recent_answers
          WHERE ${cursorCondition('answer', cursor, forward)}
          ORDER BY answered_at ${order}, id COLLATE BINARY ${order} LIMIT ?2
        )
      ) ORDER BY timeMs ${order}, rank ${order}, stableId COLLATE BINARY ${order} LIMIT ?2
      ), page_asks AS MATERIALIZED (
        SELECT a.*, a.payload_json ->> '$.askOrigin.sessionId' AS originSession,
          a.payload_json ->> '$.askOrigin.messageId' AS originId
        FROM page_keys k JOIN neo_conversation_asks a ON k.kind = 'human' AND a.sequence = k.stableId
      ), replies AS (
        SELECT ref.value AS requestId, CASE WHEN MAX(json_extract(p.payload_json, '$.workOn') IS NOT 1)
          THEN 'answered' ELSE 'acknowledged' END AS replyStatus
        FROM neo_publications p INDEXED BY idx_neo_publications_replies,
          json_each(json_extract(p.payload_json, '$.replyTo')) ref
        WHERE p.conversation_id = (SELECT id FROM current_conversation)
          AND json_extract(p.payload_json, '$.replyTo') IS NOT NULL
          AND ref.value IN (SELECT request_id FROM page_asks)
        GROUP BY ref.value
      ), deliveries AS MATERIALIZED (
        SELECT a.sequence,
          CASE WHEN m.seq IS NULL THEN (SELECT send_status FROM sdk_messages
            INDEXED BY idx_sdk_messages_session_uuid
            WHERE session_id = ?6 AND message_type = 'user' AND sdk_uuid = a.originId
              AND send_status = 'failed' ORDER BY timestamp LIMIT 1)
          ELSE COALESCE(m.send_status, 'consumed') END AS sendStatus,
          m.id AS messageDbId, s.processing_state AS processing
        FROM page_asks a
        LEFT JOIN sessions s ON s.id = a.originSession
        LEFT JOIN sdk_messages m ON m.seq = (SELECT seq FROM sdk_messages
          INDEXED BY idx_sdk_messages_session_uuid
          WHERE session_id = a.originSession AND message_type = 'user' AND sdk_uuid = a.originId
          ORDER BY timestamp LIMIT 1)
      )
      SELECT k.kind, k.timeMs, k.stableId, COALESCE(a.payload_json, p.payload_json) AS payloadJson,
        COALESCE(a.created_at, p.created_at) AS createdAt, d.sendStatus, d.messageDbId, d.processing,
        replies.replyStatus, failed.failure_reason AS reason, src.request_id AS sourceId,
        CASE json_type(src.payload_json, '$.content')
          WHEN 'text' THEN src.payload_json ->> '$.content'
          ELSE (SELECT group_concat(block.value ->> '$.text', char(10, 10) ORDER BY CAST(block.key AS INTEGER))
            FROM json_each(src.payload_json, '$.content') block WHERE block.value ->> '$.type' = 'text')
        END AS sourceText,
        CASE a.payload_json ->> '$.replyTo.kind'
          WHEN 'question' THEN (SELECT text FROM neo_questions WHERE id = a.payload_json ->> '$.replyTo.id')
          WHEN 'todo' THEN (SELECT title FROM neo_todos WHERE id = a.payload_json ->> '$.replyTo.id')
          WHEN 'ask' THEN (SELECT title FROM neo_matters WHERE id = a.payload_json ->> '$.replyTo.id')
        END AS quoteText,
        (SELECT json_group_array(retry.request_id) FROM neo_conversation_asks retry
          INDEXED BY idx_neo_conversation_asks_retry_of
          WHERE retry.conversation_id = failed.conversation_id AND retry.sequence > a.sequence
            AND json_extract(retry.payload_json, '$.retryOf') IS NOT NULL
            AND json_extract(retry.payload_json, '$.retryOf') = +failed.message_id) AS retryIds
      FROM page_keys k
      LEFT JOIN page_asks a ON k.kind = 'human' AND a.sequence = k.stableId
      LEFT JOIN deliveries d ON d.sequence = a.sequence
      LEFT JOIN replies ON replies.requestId = a.request_id
      LEFT JOIN neo_front_inputs failed ON d.sendStatus = 'failed'
        AND failed.conversation_id = a.conversation_id AND failed.message_id = a.request_id
      LEFT JOIN neo_publications p ON k.kind = 'publication' AND p.sequence = k.stableId
      LEFT JOIN neo_conversation_asks src ON src.conversation_id = p.conversation_id
        AND src.request_id = p.payload_json ->> '$.askOrigin.messageId'
        AND src.payload_json ->> '$.askOrigin.sessionId' = p.payload_json ->> '$.askOrigin.sessionId'
      ORDER BY k.timeMs ${order}, k.rank ${order}, k.stableId COLLATE BINARY ${order}`)
      .all(
        `neo:${conversationId}`,
        limit + 1,
        cursor ? new Date(cursor.timeMs).toISOString() : null,
        cursor?.timeMs ?? null,
        cursor?.stableId ?? null,
        frontSessionId(conversationId)
      ) as ProjectedFacts[];

    const hasMore = facts.length > limit;
    if (hasMore) facts.pop();
    if (!forward) facts.reverse();
    const rows = facts.map((fact) => presentRow(conversationId, fact));
    const encode = (key: StagedRow | undefined) =>
      key
        ? Buffer.from(
            JSON.stringify([conversationId, key.timeMs, key.kind, key.stableId])
          ).toString('base64url')
        : null;
    return {
      conversationId,
      rows,
      firstCursor: encode(rows[0]),
      lastCursor: encode(rows.at(-1)),
      hasMore,
    };
  }
}

function presentRow(conversationId: string, fact: ProjectedFacts): StagedRow {
  const { timeMs, stableId, createdAt, payloadJson, sourceId } = fact;
  const key = (kind: string, id: string) => JSON.stringify([conversationId, kind, id]);
  if (typeof stableId === 'string')
    return { kind: 'answer', timeMs, stableId, key: key('answer', stableId) };
  const stored = { sequence: stableId, createdAt, payloadJson };
  if (fact.kind === 'publication') {
    const publication = decodeNeoPublication(stored);
    const excerpt = neoReplyExcerpt(fact.sourceText ?? '');
    return {
      kind: 'publication',
      timeMs,
      stableId,
      key: key('publication', publication.publicationId),
      publication,
      sourceKey: sourceId ? key('ask', sourceId) : null,
      replyPreview: sourceId
        ? { kind: 'message', id: sourceId, author: 'user', excerpt: excerpt || undefined }
        : null,
    };
  }
  const ask = decodeNeoConversationAsk(stored);
  const ref = ask.replyTo;
  const retryId = neoDerivedId(`neo-retry:${conversationId}:${ask.requestId}`);
  const [presented] = presentMessageStatuses(
    [ask],
    [
      {
        ...fact,
        replyStatus: fact.replyStatus ?? undefined,
        reason: fact.reason ?? undefined,
        supersededBy: (JSON.parse(fact.retryIds) as string[]).includes(retryId)
          ? retryId
          : undefined,
      },
    ]
  );
  return {
    kind: 'human',
    timeMs,
    stableId,
    key: key('ask', ask.requestId),
    ask:
      ref && fact.quoteText && !(ref.author && ref.excerpt)
        ? { ...presented, replyTo: snapshotNeoCardQuote(ref, fact.quoteText) }
        : presented,
  };
}

export const neoTimelinePageReads = defineRepositoryOp(
  'neo.conversation.timeline.page',
  'read',
  NeoTimelinePageReads,
  ['page']
);
