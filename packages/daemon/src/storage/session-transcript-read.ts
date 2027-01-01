import { SESSION_TRANSCRIPT_PAGE_SIZE, type SessionTurnSummary } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { mapMessageRow } from '../lib/live-query/queries/messages.ts';
import { captureReadImages } from '../lib/rpc-handlers/read-image-refs.ts';
import { sdkMessageBodyAt } from './repositories/sdk-message-body-read.ts';
import {
  SDK_INJECTED_INPUT,
  SESSION_BILLING_TERMINAL,
} from './repositories/sdk-message-input-predicates.ts';
import type { Database } from './sqlite-compat.ts';

type Position = { timestamp: string; rowid: number };
type Row = Position & Record<string, unknown> & { id: string; boundary: number; kind: string };
type WireRow = Record<string, unknown> & { id: string; timestamp: number; rowid: number };
type Block = Record<string, unknown>;
type PagePosition = Row & { toolResultOnly: number; injected: number };
type PageRow = PagePosition & { read: () => Block };
type Cursor = { timestamp: number; rowid: number };
export type SessionTranscriptRead = { before?: Cursor; turnId?: string; after?: Cursor };

const TOP_LEVEL = `session_id = ?1 AND parent_tool_use_id IS NULL
  AND COALESCE(internal_compaction_turn, 0) = 0`;
const TOOL_RESULT_ONLY = 'COALESCE(tool_result_only, 1 - is_renderable) = 1';
const BOUNDARY = `((${SESSION_BILLING_TERMINAL}) OR (message_type = 'user'
  AND COALESCE(send_status, 'consumed') = 'consumed' AND NOT (${SDK_INJECTED_INPUT})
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
const STEP_CACHE_SIZE = 16_384;
const STEP_CACHE_ENTRY_CHARS = 2_048;
const STEP_CACHE_TOTAL_CHARS = 1_048_576;
type CachedStep = { message: Block; chars: number };
type StepCache = { entries: Map<string, CachedStep>; chars: number };
const transcriptStepCache = new WeakMap<Database, StepCache>();

function cacheTranscriptStep(cache: StepCache, id: string, message: Block): void {
  const encoded = JSON.stringify(message);
  const chars = encoded.length;
  if (chars > STEP_CACHE_ENTRY_CHARS) return;
  while (cache.entries.size >= STEP_CACHE_SIZE || cache.chars + chars > STEP_CACHE_TOTAL_CHARS) {
    const oldest = cache.entries.keys().next().value!;
    cache.chars -= cache.entries.get(oldest)!.chars;
    cache.entries.delete(oldest);
  }
  // Detach small projected strings from the body they were read from.
  cache.entries.set(id, { message: JSON.parse(encoded), chars });
  cache.chars += chars;
}

function* readRows(db: Database, sessionId: string, before?: Cursor): Iterable<PageRow> {
  const start = cursorPosition(before);
  const next = start && nextBoundary(db, sessionId, start, '>=');
  const rows = db
    .prepare(`SELECT id, timestamp, seq AS rowid, message_type AS kind, origin,
    send_status AS sendStatus, ${BOUNDARY} AS boundary, session_id AS sessionId,
    (message_type = 'user' AND ${TOOL_RESULT_ONLY}) AS toolResultOnly, ${SDK_INJECTED_INPUT} AS injected
    FROM sdk_messages WHERE ${TOP_LEVEL} AND ((${CHAT_ROWS}) OR (${BOUNDARY}))
      ${next ? `AND ${POSITION} <= (?2, ?3)` : ''}
    ORDER BY timestamp DESC, seq DESC`)
    .iterate(sessionId, ...(next ? [next.timestamp, next.rowid] : [])) as Iterable<PagePosition>;
  const body = db.prepare(`SELECT ${BODY} AS content FROM sdk_messages WHERE seq = ?`);
  const result = db.prepare(`SELECT ${RESULT_FACTS} AS content FROM sdk_messages WHERE seq = ?`);
  let cache = transcriptStepCache.get(db);
  if (!cache) {
    cache = { entries: new Map(), chars: 0 };
    transcriptStepCache.set(db, cache);
  }
  for (const row of rows) {
    const stepRow = row.kind === 'assistant' || row.toolResultOnly === 1;
    let message: Block | undefined;
    yield {
      ...row,
      read: () => {
        if (message) return message;
        const stored = stepRow ? cache.entries.get(row.id)?.message : undefined;
        if (stored) return (message = stored);
        const record = (row.toolResultOnly ? result : body).get(row.rowid) as { content: string };
        const parsed = parse(record.content);
        message = row.kind === 'assistant' ? projectAssistantSteps(parsed) : parsed;
        if (stepRow) cacheTranscriptStep(cache, row.id, message);
        return message;
      },
    };
  }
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

function parse(content: string): Block {
  try {
    return JSON.parse(content) ?? {};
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
  const { tool_use_result: _output, ...display } = captureReadImages(message);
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

function projectAssistantSteps(message: Block): Block {
  const content = blocksOf(message).map((block) => {
    if (block.type === 'thinking' || block.type === 'redacted_thinking')
      return { type: block.type };
    if (block.type === 'tool_use')
      return {
        type: block.type,
        id: block.id,
        name: block.name,
        summary: summaryText(block.input),
      };
    return block;
  });
  return { ...message, message: { content } };
}

function summarize(rows: PageRow[], ended: boolean, neo: boolean): WireRow | undefined {
  const replies: WireRow[] = [];
  const results = new Map<unknown, boolean>();
  let thinking = 0;
  let tools = 0;
  let start: Row | undefined;
  let current: SessionTurnSummary['current'];
  let latest: SessionTurnSummary['current'];
  for (const row of rows) {
    if (row.kind !== 'assistant' && current) continue;
    const message = row.read();
    const blocks = blocksOf(message);
    if (row.kind !== 'assistant') {
      for (const block of blocks.toReversed())
        if (block.type === 'tool_result' && !results.has(block.tool_use_id))
          results.set(block.tool_use_id, block.is_error === true);
      continue;
    }
    const text = blocks.filter((block) => visible(block, neo));
    if (text.length) {
      replies.push(wire(row, message, text));
      start = row;
    }
    for (const block of blocks.toReversed()) {
      if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        thinking++;
        start = row;
      } else if (block.type === 'tool_use') {
        tools++;
        start = row;
        if (current) continue;
        const outcome = results.get(block.id);
        const tool: NonNullable<SessionTurnSummary['current']> = {
          name: String(block.name ?? 'Tool'),
          summary: String(block.summary ?? ''),
          status:
            outcome === undefined
              ? ended
                ? 'interrupted'
                : 'running'
              : outcome
                ? 'failed'
                : 'completed',
        };
        latest ??= tool;
        if (ended || outcome === undefined) current = tool;
      }
    }
  }
  if (!start) return;
  const tail = rows[0];
  return {
    type: 'assistant',
    id: start.id,
    uuid: start.id,
    rowid: start.rowid,
    timestamp: Date.parse(start.timestamp),
    turn: {
      replies: replies.reverse(),
      thinking,
      tools,
      current: current ?? latest,
      ended,
      end: Date.parse(tail.timestamp),
      revision: tail.rowid,
    },
  };
}

type Message = { steps: PageRow[]; users: PageRow[]; ended: boolean };

function* groupMessages(source: Iterable<PageRow>): Iterable<Message> {
  let steps: PageRow[] = [];
  let users: PageRow[] = [];
  let ended = false;
  for (const row of source) {
    const prompt = row.kind === 'user' && !row.toolResultOnly;
    const answers =
      row.kind === 'assistant' ||
      !!row.toolResultOnly ||
      (prompt && blocksOf(row.read()).some((block) => block.type === 'tool_result'));
    if (prompt && !row.injected) users.push(row);
    if (row.boundary) {
      if (steps.length || users.length) yield { steps, users, ended };
      steps = [];
      users = [];
      ended = true;
    }
    if (answers) steps.push(row);
  }
  if (steps.length || users.length) yield { steps, users, ended };
}

function bubble(row: PageRow): WireRow | undefined {
  const message = row.read();
  const content = (message.message as { content?: unknown } | undefined)?.content;
  const blocks = blocksOf(message);
  const toolResult = blocks.some((block) => block.type === 'tool_result');
  const text = blocks.filter(
    (block) => visible(block, false) && (!toolResult || block.type === 'text')
  );
  if (message.inputKind === 'system' || !(typeof content === 'string' ? content : text.length))
    return;
  return wire(row, message, typeof content === 'string' ? content : text);
}

function pageMessages(
  messages: Iterable<Message>,
  limit: number,
  before: Cursor | undefined,
  sessionId: string
) {
  const pages: WireRow[][] = [];
  const withinPage = (row: WireRow) =>
    !before ||
    row.timestamp < before.timestamp ||
    (row.timestamp === before.timestamp && row.rowid < before.rowid);
  for (const message of messages) {
    const rows = [
      ...message.users.map(bubble),
      summarize(message.steps, message.ended, sessionId.startsWith('neo:')),
    ].filter((row): row is WireRow => !!row && withinPage(row));
    if (rows.length)
      pages.push(rows.sort((a, b) => a.timestamp - b.timestamp || a.rowid - b.rowid));
    if (pages.length > limit) break;
  }
  return { rows: pages.slice(0, limit).reverse().flat(), hasMore: pages.length > limit };
}

const page = (superpipe({})('session-transcript-page') as PipelineAPI)
  .input(['db', 'sessionId', 'before', 'limit'])
  .pipe(readRows, ['db', 'sessionId', 'before'], 'source')
  .pipe(groupMessages, 'source', 'messages')
  .pipe(pageMessages, ['messages', 'limit', 'before', 'sessionId'], 'page')
  .end('page') as (
  db: Database,
  sessionId: string,
  before: Cursor | undefined,
  limit: number
) => ReturnType<typeof pageMessages>;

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

function projectDetails(rows: Row[]): ReturnType<typeof pageMessages> {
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
