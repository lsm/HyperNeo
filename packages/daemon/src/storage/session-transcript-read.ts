import { SESSION_TRANSCRIPT_PAGE_SIZE, type SessionTurnSummary } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { mapMessageRow } from '../lib/live-query/queries/messages.ts';
import { sdkMessageBodyAt } from './repositories/sdk-message-body-read.ts';
import { SESSION_BILLING_TERMINAL } from './repositories/sdk-message-input-predicates.ts';
import type { Database } from './sqlite-compat.ts';

type Position = { timestamp: string; rowid: number };
type Row = Position & Record<string, unknown> & { id: string; boundary: number; kind: string };
type WireRow = Record<string, unknown> & { id: string; timestamp: number; rowid: number };
type Block = Record<string, unknown>;
type Cursor = { timestamp: number; rowid: number };
export type SessionTranscriptRead = { before?: Cursor; turnId?: string; after?: Cursor };

const TOP_LEVEL = `session_id = ?1 AND parent_tool_use_id IS NULL
  AND COALESCE(internal_compaction_turn, 0) = 0`;
const TOOL_RESULT_ONLY = 'COALESCE(tool_result_only, 1 - is_renderable) = 1';
const BOUNDARY = `((${SESSION_BILLING_TERMINAL}) OR (message_type = 'user'
  AND COALESCE(send_status, 'consumed') = 'consumed'
  AND COALESCE(input_kind, '') != 'system' AND COALESCE(is_replay, 0) = 0
  AND NOT (${TOOL_RESULT_ONLY})))`;
const POSITION = '(timestamp, seq)';
const BODY = sdkMessageBodyAt('sdk_messages.seq');
const RESULT_FACTS = `(SELECT json_object('type', 'user', 'message', json_object('content',
  json_group_array(json_object('type', 'tool_result', 'tool_use_id', value ->> 'tool_use_id',
    'is_error', value -> 'is_error'))))
    FROM json_each(CASE WHEN json_valid(${BODY}) THEN ${BODY} END, '$.message.content')
    WHERE type = 'object' AND value ->> 'type' = 'tool_result')`;
const CHAT_ROWS = `message_type IN ('assistant', 'user')
  AND send_status IS NOT 'deferred' AND message_subtype_norm != 'thinking_tokens'`;
const DETAILS_LIMIT = 200;

function readRows(db: Database, sessionId: string, before?: Cursor) {
  const start = cursorPosition(before);
  const next = start && nextBoundary(db, sessionId, start, '>=');
  return db
    .prepare(`SELECT id, timestamp, seq AS rowid, message_type AS kind, origin,
    send_status AS sendStatus, ${BOUNDARY} AS boundary, session_id AS sessionId,
    CASE WHEN ${SESSION_BILLING_TERMINAL} THEN NULL
      WHEN message_type = 'user' AND ${TOOL_RESULT_ONLY} THEN ${RESULT_FACTS}
      ELSE ${BODY} END AS content
    FROM sdk_messages WHERE ${TOP_LEVEL} AND ((${CHAT_ROWS}) OR (${BOUNDARY}))
      ${next ? `AND ${POSITION} <= (?2, ?3)` : ''}
    ORDER BY timestamp DESC, seq DESC`)
    .iterate(sessionId, ...(next ? [next.timestamp, next.rowid] : [])) as Iterable<Row>;
}

function cursorPosition(cursor?: Cursor): Position | undefined {
  if (!cursor) return;
  if (
    !Number.isSafeInteger(cursor.rowid) ||
    cursor.rowid < 1 ||
    !Number.isSafeInteger(cursor.timestamp)
  )
    throw new Error('Invalid transcript cursor');
  return { timestamp: new Date(cursor.timestamp).toISOString(), rowid: cursor.rowid };
}

function nextBoundary(db: Database, sessionId: string, start: Position, comparison: '>' | '>=') {
  return db
    .prepare(`SELECT timestamp, seq AS rowid FROM sdk_messages WHERE ${TOP_LEVEL}
    AND ${POSITION} ${comparison} (?2, ?3) AND ${BOUNDARY} ORDER BY timestamp, seq LIMIT 1`)
    .get(sessionId, start.timestamp, start.rowid) as Position | null;
}

function parse(row: Row): Record<string, unknown> {
  try {
    return JSON.parse(String(row.content)) ?? {};
  } catch {
    return {};
  }
}

function blocksOf(message: Record<string, unknown>): Block[] {
  const content = (message.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? content.filter((b) => b && typeof b === 'object') : [];
}

function visible(block: Block, neo: boolean) {
  return (
    block.type === 'image' ||
    (block.type === 'text' &&
      typeof block.text === 'string' &&
      !!block.text &&
      (!neo || block.text.trim() !== 'Done.'))
  );
}

function wire(row: Row, message: Record<string, unknown>, content: unknown): WireRow {
  const { tool_use_result: _output, ...display } = message;
  return mapMessageRow({
    ...row,
    timestamp: Date.parse(row.timestamp),
    content: JSON.stringify({ ...display, message: { role: row.kind, content } }),
  }) as WireRow;
}

function summaryText(input: unknown) {
  if (!input || typeof input !== 'object') return '';
  const fields = input as Record<string, unknown>;
  const text = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt']
    .map((key) => fields[key])
    .find((value): value is string => typeof value === 'string' && !!value);
  return text?.slice(0, 500).split('\n', 1)[0] ?? '';
}

function summarize(rows: Row[], ended: boolean, neo: boolean): WireRow | undefined {
  const replies: WireRow[] = [];
  const tools: { id: unknown; name: string; input: unknown }[] = [];
  const results = new Map<unknown, boolean>();
  let thinking = 0;
  let start: Row | undefined;
  for (const row of rows) {
    const message = parse(row);
    const blocks = blocksOf(message);
    const text = blocks.filter((block) => visible(block, neo));
    if (row.kind === 'assistant') {
      if (text.length) replies.push(wire(row, message, text));
      for (const block of blocks) {
        if (block.type === 'thinking' || block.type === 'redacted_thinking') thinking++;
        else if (block.type === 'tool_use')
          tools.push({ id: block.id, name: String(block.name ?? 'Tool'), input: block.input });
      }
      if (!start && (text.length || tools.length || thinking)) start = row;
    } else {
      for (const block of blocks)
        if (block.type === 'tool_result') results.set(block.tool_use_id, block.is_error === true);
    }
  }
  if (!start) return;
  const last = ended
    ? tools.at(-1)
    : (tools.findLast((tool) => !results.has(tool.id)) ?? tools.at(-1));
  const current: SessionTurnSummary['current'] = last && {
    name: last.name,
    summary: summaryText(last.input),
    status: !results.has(last.id)
      ? ended
        ? 'interrupted'
        : 'running'
      : results.get(last.id)
        ? 'failed'
        : 'completed',
  };
  const tail = rows.at(-1)!;
  return {
    type: 'assistant',
    id: start.id,
    uuid: start.id,
    rowid: start.rowid,
    timestamp: Date.parse(start.timestamp),
    turn: {
      replies,
      thinking,
      tools: tools.length,
      current,
      ended,
      end: Date.parse(tail.timestamp),
      revision: tail.rowid,
    },
  };
}

function projectPage(
  source: Iterable<Row>,
  limit: number,
  before: Cursor | undefined,
  sessionId: string
) {
  const rows: WireRow[] = [];
  const withinPage = (row: WireRow) =>
    !before ||
    row.timestamp < before.timestamp ||
    (row.timestamp === before.timestamp && row.rowid < before.rowid);
  let group: Row[] = [];
  let users: WireRow[] = [];
  let ended = false;
  const flush = () => {
    const turn = summarize(group.reverse(), ended, sessionId.startsWith('neo:'));
    if (turn && withinPage(turn)) users.push(turn);
    rows.push(...users.sort((a, b) => b.timestamp - a.timestamp || b.rowid - a.rowid));
    group = [];
    users = [];
    ended = true;
  };
  for (const row of source) {
    if (row.boundary) flush();
    if (rows.length > limit) break;
    if (row.kind === 'assistant') group.push(row);
    if (row.kind !== 'user') continue;
    const message = parse(row);
    const content = (message.message as { content?: unknown } | undefined)?.content;
    const blocks = blocksOf(message);
    const toolResult = blocks.some((block) => block.type === 'tool_result');
    if (toolResult) group.push(row);
    const text = blocks.filter(
      (block) => visible(block, false) && (!toolResult || block.type === 'text')
    );
    if (message.inputKind === 'system' || !(typeof content === 'string' ? content : text.length))
      continue;
    const user = wire(row, message, typeof content === 'string' ? content : text);
    if (withinPage(user)) users.push(user);
  }
  if (rows.length <= limit) flush();
  return { rows: rows.slice(0, limit).reverse(), hasMore: rows.length > limit };
}

const page = (superpipe({})('session-transcript-page') as PipelineAPI)
  .input(['db', 'sessionId', 'before', 'limit'])
  .pipe(readRows, ['db', 'sessionId', 'before'], 'source')
  .pipe(projectPage, ['source', 'limit', 'before', 'sessionId'], 'page')
  .end('page') as (
  db: Database,
  sessionId: string,
  before: Cursor | undefined,
  limit: number
) => ReturnType<typeof projectPage>;

function readTurnRows(db: Database, sessionId: string, turnId: string, cursor?: Cursor) {
  const start = db
    .prepare(`SELECT timestamp, seq AS rowid FROM sdk_messages WHERE ${TOP_LEVEL}
    AND id = ?2 AND message_type = 'assistant'`)
    .get(sessionId, turnId) as Position | null;
  if (!start) return [];
  const next = nextBoundary(db, sessionId, start, '>');
  const after = cursorPosition(cursor);
  return db
    .prepare(`SELECT id, timestamp, seq AS rowid, session_id AS sessionId, ${BODY} AS content
    FROM sdk_messages WHERE ${TOP_LEVEL} AND (${CHAT_ROWS}) AND ${POSITION} >= (?2, ?3)
      AND (message_type = 'assistant' OR COALESCE(has_tool_result, 1 - is_renderable) = 1)
      ${next ? `AND ${POSITION} <= (?4, ?5)` : ''}
      ${after ? `AND ${POSITION} > (?${next ? 6 : 4}, ?${next ? 7 : 5})` : ''}
    ORDER BY timestamp, seq LIMIT ${DETAILS_LIMIT + 1}`)
    .all(
      sessionId,
      start.timestamp,
      start.rowid,
      ...(next ? [next.timestamp, next.rowid] : []),
      ...(after ? [after.timestamp, after.rowid] : [])
    ) as Row[];
}

function projectDetails(rows: Row[]): ReturnType<typeof projectPage> {
  return {
    rows: rows
      .slice(0, DETAILS_LIMIT)
      .map((row) => mapMessageRow({ ...row, timestamp: Date.parse(row.timestamp) }) as WireRow),
    hasMore: rows.length > DETAILS_LIMIT,
  };
}

const turn = (superpipe({})('session-transcript-turn') as PipelineAPI)
  .input(['db', 'sessionId', 'turnId', 'after'])
  .pipe(readTurnRows, ['db', 'sessionId', 'turnId', 'after'], 'source')
  .pipe(projectDetails, 'source', 'page')
  .end('page') as (
  db: Database,
  sessionId: string,
  turnId: string,
  after?: Cursor
) => ReturnType<typeof projectDetails>;

export function readSessionTranscript(
  db: Database,
  sessionId: string,
  args: SessionTranscriptRead,
  limit = SESSION_TRANSCRIPT_PAGE_SIZE
) {
  return args.turnId
    ? turn(db, sessionId, args.turnId, args.after)
    : page(db, sessionId, args.before, limit);
}
