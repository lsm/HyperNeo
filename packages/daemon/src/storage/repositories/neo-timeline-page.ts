import { neoReplyExcerpt } from '@hyperneo/shared/types/neo-ask';
import type { NeoConversationTimelinePage } from '@hyperneo/shared/types/neo-conversation-timeline';
import { z } from 'zod';
import { NEO_ANSWERED_CARDS_LIMIT, previewNeoAnsweredCard } from '../../lib/neo/answered-cards.ts';
import { snapshotNeoCardQuote } from '../../lib/neo/card-quote.ts';
import { presentAskMedia, presentPublicationMedia } from '../../lib/neo/conversation-media.ts';
import { presentNeoAskImageRefs } from '../../lib/neo/conversation-page.ts';
import { neoDerivedId } from '../../lib/neo/derived-id.ts';
import { frontSessionId } from '../../lib/neo/front-mode.ts';
import { presentMessageStatuses, type Fact } from '../../lib/neo/message-status.ts';
import { neoSystemCardPacks } from '../../lib/neo/packs/system-cards.ts';
import {
  presentStagedVideos,
  type StagedVideoFact,
} from '../../lib/neo/staged-video-projection.ts';
import { stagedVideoText } from '../../lib/neo/staged-video-text.ts';
import {
  decodeNeoConversationAsk,
  type NeoConversationAskImageRow,
} from './neo-conversation-ask-repository.ts';
import { decodeNeoPublication } from './neo-publication-repository.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { decodeRecentAnswerRow, type RecentAnswerRow } from './neo-answered-card-read.ts';

type TimelineRow = NeoConversationTimelinePage['rows'][number];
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
  imagesJson: string;
  videosJson: string | null;
  replyStatus: Fact['replyStatus'] | null;
  answerJson: string | null;
  answerTodosJson: string | null;
} & Pick<Fact, 'sendStatus' | 'messageDbId' | 'processing'>;

const rank = { human: 0, publication: 1, answer: 5 } as const;
const answersByScope = (scope: '?1' | "'shared'") => `SELECT answered_at, id FROM neo_questions
  WHERE scope = ${scope} AND answered_at IS NOT NULL AND answered_by IS NOT NULL
  ORDER BY answered_at DESC, id DESC LIMIT ${NEO_ANSWERED_CARDS_LIMIT}`;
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
export const NeoTimelineReadInput = z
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

  page(
    input: z.input<typeof NeoTimelineReadInput>,
    includeLocalVideos = false
  ): NeoConversationTimelinePage {
    const { conversationId, cursor: encoded, direction, limit } = NeoTimelineReadInput.parse(input);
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
      .prepare(`WITH RECURSIVE current_conversation AS MATERIALIZED (
        SELECT id FROM neo_conversation WHERE singleton = 1 AND id = substr(?1, 5)
      ), recent_answers AS MATERIALIZED (
        SELECT answers.answered_at, answers.id FROM current_conversation CROSS JOIN (
          SELECT * FROM (${answersByScope('?1')})
          UNION ALL
          SELECT * FROM (${answersByScope("'shared'")})
        ) answers
        ORDER BY answers.answered_at DESC, answers.id DESC LIMIT ${NEO_ANSWERED_CARDS_LIMIT}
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
      ), retry_chain(sequence, conversation_id, request_id, retry_of) AS (
        SELECT a.sequence, a.conversation_id, a.request_id, a.payload_json ->> '$.retryOf'
        FROM page_asks a
        WHERE ?7 AND EXISTS (
          SELECT 1 FROM json_each(a.payload_json, '$.content') block
          WHERE instr(CASE block.type
            WHEN 'text' THEN block.value
            WHEN 'object' THEN CASE WHEN block.value ->> '$.type' = 'text'
              THEN block.value ->> '$.text' END
          END, ?8) = 1
        )
        UNION
        SELECT chain.sequence, parent.conversation_id, parent.request_id,
          parent.payload_json ->> '$.retryOf'
        FROM retry_chain chain JOIN neo_conversation_asks parent
          ON parent.conversation_id = chain.conversation_id AND parent.request_id = chain.retry_of
      ), videos AS (
        SELECT root.sequence, json_group_array(json_object(
          'artifactId', f.artifact_id, 'sourcePath', f.source_path,
          'snapshot', f.sha256, 'displayName', f.receipt ->> '$.artifact.title'
        ) ORDER BY f.created_at, f.artifact_id) AS refs
        FROM retry_chain root CROSS JOIN artifact_files f
          ON f.context_kind = 'message' AND f.context_id = root.request_id
        WHERE root.retry_of IS NULL
        GROUP BY root.sequence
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
        a.reply_status AS replyStatus, failed.failure_reason AS reason, src.request_id AS sourceId,
        videos.refs AS videosJson,
        CASE WHEN q.id IS NOT NULL THEN json_object(
          'id', q.id, 'askId', q.matter_id, 'todoId', q.todo_id, 'kind', q.kind, 'text', q.text,
          'options', q.options, 'todos', q.todos, 'cause', q.cause, 'subject', q.subject_json,
          'yesLabel', q.yes_label, 'noLabel', q.no_label, 'answer', q.answer,
          'answeredAt', k.timeMs, 'answeredBy', q.answered_by) END AS answerJson,
        CASE WHEN q.id IS NOT NULL THEN (SELECT json_group_array(json_object('id', t.id, 'title', t.title))
          FROM neo_todos t WHERE t.id IN (SELECT value FROM json_each(q.todos) UNION SELECT q.todo_id)
        ) END AS answerTodosJson,
        (SELECT json_group_array(json_object('requestId', i.request_id, 'index', i.block_index,
          'width', i.width, 'height', i.height, 'thumbnail',
          json(CASE WHEN length(i.thumbnail_media_type) AND length(i.thumbnail_data)
            THEN json_object('mediaType', i.thumbnail_media_type, 'data', i.thumbnail_data) END)))
          FROM neo_conversation_ask_images i
          WHERE i.conversation_id = a.conversation_id AND i.request_id = a.request_id) AS imagesJson,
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
      LEFT JOIN videos ON videos.sequence = a.sequence
      LEFT JOIN deliveries d ON d.sequence = a.sequence
      LEFT JOIN neo_front_inputs failed ON d.sendStatus = 'failed'
        AND failed.conversation_id = a.conversation_id AND failed.message_id = a.request_id
      LEFT JOIN neo_publications p ON k.kind = 'publication' AND p.sequence = k.stableId
      LEFT JOIN neo_questions q ON k.kind = 'answer' AND q.id = k.stableId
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
        frontSessionId(conversationId),
        Number(includeLocalVideos),
        stagedVideoText('')
      ) as ProjectedFacts[];

    const hasMore = facts.length > limit;
    if (hasMore) facts.pop();
    if (!forward) facts.reverse();
    const rows = facts.map((fact) => presentRow(conversationId, fact));
    const encode = (key: TimelineRow | undefined) =>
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

function presentRow(conversationId: string, fact: ProjectedFacts): TimelineRow {
  const { timeMs, stableId, createdAt, payloadJson, sourceId } = fact;
  const key = (kind: string, id: string) => JSON.stringify([conversationId, kind, id]);
  if (typeof stableId === 'string')
    return {
      kind: 'answer',
      timeMs,
      stableId,
      key: key('answer', stableId),
      answer: previewNeoAnsweredCard(
        decodeRecentAnswerRow(JSON.parse(fact.answerJson!) as RecentAnswerRow),
        JSON.parse(fact.answerTodosJson!) as { id: string; title: string }[],
        neoSystemCardPacks
      ),
    };
  const stored = { sequence: stableId, createdAt, payloadJson };
  if (fact.kind === 'publication') {
    const publication = decodeNeoPublication(stored);
    const excerpt = neoReplyExcerpt(fact.sourceText ?? '');
    return {
      kind: 'publication',
      timeMs,
      stableId,
      key: key('publication', publication.publicationId),
      publication: presentPublicationMedia(publication),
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
  const [withImages] = presentNeoAskImageRefs(
    [presented],
    JSON.parse(fact.imagesJson) as NeoConversationAskImageRow[]
  );
  const withMedia = fact.videosJson
    ? presentStagedVideos(withImages, JSON.parse(fact.videosJson) as StagedVideoFact[])
    : withImages;
  const projected = presentAskMedia(withMedia);
  return {
    kind: 'human',
    timeMs,
    stableId,
    key: key('ask', ask.requestId),
    ask:
      ref && fact.quoteText && !(ref.author && ref.excerpt)
        ? { ...projected, replyTo: snapshotNeoCardQuote(ref, fact.quoteText) }
        : projected,
  };
}

export const neoTimelinePageReads = defineRepositoryOp(
  'neo.conversation.timeline.page',
  'read',
  NeoTimelinePageReads,
  ['page']
);
