import {
  buildFtsQuery,
  buildFtsTerms,
  buildShortSearchPattern,
  messageSearchPolicy,
} from './message-search.ts';
import type { Database as BunDatabase } from './sqlite-compat.ts';
import { cosineSimilarity } from './vector-similarity.ts';

const SMALL_GROUP_LIMIT = 128;
const MATCH_CAP = 2_000;
const SNIPPETS_PER_CHAT = 2;
const FUSION_K = 60;
const VECTOR_SCAN_TURNS = 10_000;
const VECTOR_REREAD_TURNS = 100;
const VECTOR_READ_BATCH = 500;
const VECTOR_TOP_TURNS = 200;
const MIN_SIMILARITY = 0.3;
const SEMANTIC_SNIPPET_CHARS = 240;
const PREVIEW_CHARS = 66;
const EXACT_MATCH_BONUS = 100;

export function readSearchRows(
  db: BunDatabase,
  sql: string,
  bindings: readonly (string | number)[]
): unknown[] {
  return db.prepare(sql).all(...bindings) as unknown[];
}

export interface WorkChatSnippet {
  match: 'exact' | 'semantic';
  messageId: string;
  sessionId: string | null;
  role: string;
  at: number;
  text: string;
}

export type WorkChatKind = 'message' | 'task' | 'codex' | 'claude';
export const WORK_CHAT_KINDS: readonly WorkChatKind[] = ['message', 'task', 'codex', 'claude'];

function kindFilter(column: string, kinds: readonly WorkChatKind[]): string {
  return `${column} IN (${kinds.map((kind) => `'${kind}'`).join(', ')})`;
}

export interface WorkChatMatch {
  kind: WorkChatKind;
  sessionId: string | null;
  taskId: string | null;
  hits: number;
  lastHitAt: number;
  score: number;
  snippets: WorkChatSnippet[];
}

interface WorkChatHitRow {
  id: number;
  kind: WorkChatKind;
  chat: string;
  sessionId: string | null;
  taskId: string | null;
  messageId: string;
  role: string;
  at: number | string | null;
  hits: number;
  lastHitAt: number | string | null;
}

function toTime(value: number | string | null): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

type ChatCandidate = Omit<WorkChatMatch, 'score'>;

function chatKey(chat: ChatCandidate): string {
  return chat.taskId ?? chat.sessionId ?? '';
}

export function fuseWorkChats(
  keyword: readonly ChatCandidate[],
  semantic: readonly ChatCandidate[] = []
): WorkChatMatch[] {
  const lists = [keyword, semantic].map(
    (list) => new Map(list.map((chat, rank) => [chatKey(chat), rank]))
  );
  const union = new Map<string, ChatCandidate>();
  for (const chat of [...semantic, ...keyword]) union.set(chatKey(chat), chat);
  const candidates = [...union.values()];
  const recency = new Map(
    [...candidates].sort((a, b) => b.lastHitAt - a.lastHitAt).map((chat, rank) => [chat, rank])
  );
  return candidates
    .map((chat) => {
      const ranks = [...lists.map((list) => list.get(chatKey(chat))), recency.get(chat)];
      const fused = ranks.reduce<number>(
        (sum, rank) => (rank === undefined ? sum : sum + 1 / (FUSION_K + rank + 1)),
        0
      );
      const bonus = lists[0].has(chatKey(chat)) ? EXACT_MATCH_BONUS : 0;
      return { ...chat, score: Math.round(fused * 1e6) / 1e3 + bonus };
    })
    .sort((a, b) => b.score - a.score || b.lastHitAt - a.lastHitAt);
}

type HeldVector = { id: number; embedding: Uint8Array; savedAt: number };
export type HeldTurnVectors = Map<WorkChatKind, { space: string; turns: Map<number, HeldVector> }>;

function readNewestVectors(
  db: BunDatabase,
  kind: WorkChatKind,
  model: string,
  dimensions: number,
  held: HeldTurnVectors
): HeldVector[] {
  const space = `${model}:${dimensions}`;
  const before = held.get(kind);
  const known = before?.space === space ? before.turns : undefined;
  const newest = `SELECT id FROM message_search_content WHERE kind = ? ORDER BY id DESC LIMIT ${VECTOR_SCAN_TURNS}`;
  if (!known?.size) {
    const rows = readSearchRows(
      db,
      `SELECT v.content_id AS id, v.embedding, v.embedded_at AS savedAt
         FROM message_search_vectors v NOT INDEXED
         WHERE v.content_id IN (${newest}) AND v.model = ? AND v.dimensions = ?
         ORDER BY v.content_id DESC`,
      [kind, model, dimensions]
    ) as HeldVector[];
    held.set(kind, { space, turns: new Map(rows.map((row) => [row.id, row])) });
    return rows;
  }
  const ids = (
    readSearchRows(
      db,
      `SELECT v.content_id AS id FROM (${newest}) newest
         CROSS JOIN message_search_vectors v ON v.content_id = newest.id
         WHERE v.model = ? AND v.dimensions = ? ORDER BY newest.id DESC`,
      [kind, model, dimensions]
    ) as Array<{ id: number }>
  ).map(({ id }) => id);
  const turns = new Map(readVectors(db, ids.slice(0, VECTOR_REREAD_TURNS)));
  const noIdReused = [...turns].some(([id, { savedAt }]) => known.get(id)?.savedAt === savedAt);
  const missing: number[] = [];
  for (const id of ids.slice(VECTOR_REREAD_TURNS)) {
    const vector = noIdReused ? known.get(id) : undefined;
    if (vector) turns.set(id, vector);
    else missing.push(id);
  }
  for (let at = 0; at < missing.length; at += VECTOR_READ_BATCH) {
    for (const [id, vector] of readVectors(db, missing.slice(at, at + VECTOR_READ_BATCH)))
      turns.set(id, vector);
  }
  held.set(kind, { space, turns });
  return ids.flatMap((id) => turns.get(id) ?? []);
}

function readVectors(db: BunDatabase, ids: readonly number[]): Array<[number, HeldVector]> {
  return (
    readSearchRows(
      db,
      `SELECT content_id AS id, embedding, embedded_at AS savedAt FROM message_search_vectors
          WHERE content_id IN (${ids.map(() => '?').join(', ')})`,
      ids
    ) as HeldVector[]
  ).map((vector) => [vector.id, vector]);
}

export function vectorWorkChats(
  db: BunDatabase,
  tables: { sessions: boolean; spaceTasks: boolean },
  vector: Float32Array,
  model: string,
  limit: number,
  kinds: readonly WorkChatKind[] = WORK_CHAT_KINDS,
  held: HeldTurnVectors = new Map()
): ChatCandidate[] {
  const ranked = rankVectorTurns(
    vector,
    kinds.flatMap((kind) => readNewestVectors(db, kind, model, vector.length, held))
  );
  const rows = new Map<number, VectorTurnRow>();
  for (let at = 0; at < ranked.length && rows.size < VECTOR_TOP_TURNS; at += VECTOR_TOP_TURNS) {
    const batch = ranked.slice(at, at + VECTOR_TOP_TURNS);
    const visible = new Map(readVisibleTurns(db, tables, batch).map((row) => [row.id, row]));
    for (const { id } of batch) {
      const row = visible.get(id);
      if (row && rows.size < VECTOR_TOP_TURNS) rows.set(id, row);
    }
  }
  const top = [...rows.values()];
  return groupVectorTurns(top, top, limit);
}

type ScannedVectorTurn = Pick<HeldVector, 'id' | 'embedding'>;
type VectorTurnRow = Omit<WorkChatHitRow, 'hits' | 'lastHitAt'> & { body: string | null };

export function rankVectorTurns(
  vector: Float32Array,
  scanned: readonly ScannedVectorTurn[]
): Array<{ id: number; similarity: number }> {
  return scanned
    .map((row) => {
      const stored = new Float32Array(
        row.embedding.buffer,
        row.embedding.byteOffset,
        Math.floor(row.embedding.byteLength / 4)
      );
      return { id: row.id, similarity: cosineSimilarity(vector, stored) ?? -1 };
    })
    .filter((row) => row.similarity >= MIN_SIMILARITY)
    .sort((a, b) => b.similarity - a.similarity);
}

function readVisibleTurns(
  db: BunDatabase,
  tables: { sessions: boolean; spaceTasks: boolean },
  turns: readonly { id: number }[]
): VectorTurnRow[] {
  const policy = messageSearchPolicy(tables);
  return readSearchRows(
    db,
    `SELECT msc.id, msc.kind, COALESCE(msc.task_id, msc.session_id) AS chat,
         msc.session_id AS sessionId, msc.task_id AS taskId,
         COALESCE(msc.message_id, msc.source_id) AS messageId,
         COALESCE(msc.message_type, msc.kind) AS role, msc.timestamp AS at, msc.body
       FROM message_search_content msc ${policy.joins}
      WHERE msc.id IN (${turns.map(() => '?').join(', ')})
        AND COALESCE(msc.task_id, msc.session_id) IS NOT NULL
        AND (msc.kind != 'message' OR (1 = 1 ${policy.where}))`,
    turns.map(({ id }) => id)
  ) as VectorTurnRow[];
}

export function groupVectorTurns(
  top: readonly { id: number }[],
  rows: readonly VectorTurnRow[],
  limit: number
): ChatCandidate[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const chats = new Map<string, ChatCandidate>();
  for (const { id } of top) {
    const row = byId.get(id);
    if (!row) continue;
    const at = toTime(row.at);
    const chat = chats.get(row.chat) ?? {
      kind: row.kind,
      sessionId: row.sessionId,
      taskId: row.taskId,
      hits: 0,
      lastHitAt: 0,
      snippets: [],
    };
    chat.hits += 1;
    chat.lastHitAt = Math.max(chat.lastHitAt, at);
    if (chat.snippets.length < SNIPPETS_PER_CHAT) {
      const body = row.body ?? '';
      chat.snippets.push({
        match: 'semantic',
        messageId: row.messageId,
        sessionId: row.sessionId,
        role: row.role,
        at,
        text:
          body.length > SEMANTIC_SNIPPET_CHARS ? `${body.slice(0, SEMANTIC_SNIPPET_CHARS)}…` : body,
      });
    }
    chats.set(row.chat, chat);
  }
  return [...chats.values()].slice(0, limit);
}

export function matchPreview(body: string, terms: readonly string[]): string {
  if (body.length <= PREVIEW_CHARS) return body;
  const found = [...new Map(terms.map((term) => [term.toLowerCase(), term])).values()]
    .flatMap((term) =>
      [...body.matchAll(new RegExp(term, 'giu'))].map((match) => ({
        term,
        start: match.index,
        end: match.index + match[0].length,
      }))
    )
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const windowFrom = (from: number, first: number) => {
    const seen = new Set<string>();
    const limit = from + PREVIEW_CHARS;
    let end = from;
    let repeats = 0;
    for (let at = first; at < found.length && found[at].start < limit; at += 1) {
      const fits = found[at].end - found[at].start <= PREVIEW_CHARS;
      if (fits && found[at].end > limit) continue;
      if (seen.has(found[at].term)) repeats += 1;
      seen.add(found[at].term);
      end = Math.min(limit, Math.max(end, found[at].end));
    }
    return { from, score: seen.size * PREVIEW_CHARS + repeats, end };
  };
  const best = found
    .map((match, at) => windowFrom(match.start, at))
    .reduce((top, next) => (next.score > top.score ? next : top), windowFrom(0, 0));
  const spare = Math.max(0, PREVIEW_CHARS - (best.end - best.from));
  const centred = best.from === 0 ? 0 : best.from - Math.floor(spare / 2);
  const start = Math.max(0, Math.min(centred, body.length - PREVIEW_CHARS));
  const from = splitsPair(body, start) ? start + 1 : start;
  const to = start + PREVIEW_CHARS - (splitsPair(body, start + PREVIEW_CHARS) ? 1 : 0);
  return `${from > 0 ? '…' : ''}${body.slice(from, to)}${to < body.length ? '…' : ''}`;
}

function splitsPair(text: string, at: number): boolean {
  return /[\uD800-\uDBFF]/.test(text[at - 1] ?? '') && /[\uDC00-\uDFFF]/.test(text[at] ?? '');
}

function keywordWorkChats(
  db: BunDatabase,
  tables: { sessions: boolean; spaceTasks: boolean },
  query: string,
  limit: number,
  kinds: readonly WorkChatKind[]
): ChatCandidate[] {
  const ftsQuery = buildFtsQuery(query);
  const short = !ftsQuery && buildShortSearchPattern(query);
  if (!ftsQuery && !short) return [];
  const policy = messageSearchPolicy(tables);
  const filtered = !short && kinds.length < WORK_CHAT_KINDS.length;
  const smallGroup =
    filtered &&
    readSearchRows(
      db,
      `SELECT 1 FROM sqlite_master WHERE name = 'message_search_fts' AND sql LIKE '%trigram%'
        AND NOT EXISTS (SELECT 1 FROM message_search_content WHERE ${kindFilter('kind', kinds)}
          LIMIT 1 OFFSET ${SMALL_GROUP_LIMIT})`,
      []
    ).length > 0;
  const source = short
    ? 'message_search_content mk'
    : smallGroup
      ? 'message_search_content mk CROSS JOIN message_search_fts ON message_search_fts.rowid = mk.id'
      : 'message_search_fts CROSS JOIN message_search_content mk ON mk.id = message_search_fts.rowid';
  const bounds =
    filtered && !smallGroup
      ? `AND message_search_fts.rowid BETWEEN
         (SELECT min(id) FROM message_search_content WHERE ${kindFilter('kind', kinds)}) AND
         (SELECT max(id) FROM message_search_content WHERE ${kindFilter('kind', kinds)})`
      : '';
  const score = short
    ? '0'
    : `CASE WHEN EXISTS (
         SELECT 1 FROM message_search_fts
          WHERE message_search_fts MATCH replace(?1, ' ', ' OR ')
          ORDER BY message_search_fts.rowid DESC
          LIMIT 1 OFFSET ${MATCH_CAP}
       ) THEN 0 ELSE bm25(message_search_fts) END`;
  const rows = db
    .prepare(
      `WITH matched AS (
         SELECT mk.id, ${score} AS score
           FROM ${source}
          WHERE ${short ? `mk.title LIKE ? ESCAPE '\\'` : 'message_search_fts MATCH ?1'} AND ${kindFilter('mk.kind', kinds)} ${bounds}
          ORDER BY ${short || smallGroup ? 'mk.id' : 'message_search_fts.rowid'} DESC LIMIT ${MATCH_CAP}
       ),
       hits AS (
         SELECT m.id, m.score, msc.kind, COALESCE(msc.task_id, msc.session_id) AS chat,
           msc.session_id AS sessionId, msc.task_id AS taskId,
           COALESCE(msc.message_id, msc.source_id) AS messageId,
           COALESCE(msc.message_type, msc.kind) AS role, msc.timestamp AS at
         FROM matched m JOIN message_search_content msc ON msc.id = m.id
         ${policy.joins}
         WHERE COALESCE(msc.task_id, msc.session_id) IS NOT NULL
           AND (msc.kind != 'message' OR (1 = 1 ${policy.where}))
       ),
       ranked AS (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY chat ORDER BY score, at DESC) AS rn,
           COUNT(*) OVER (PARTITION BY chat) AS hits,
           MAX(at) OVER (PARTITION BY chat) AS lastHitAt,
           MIN(score) OVER (PARTITION BY chat) AS best
         FROM hits
       )
       SELECT id, kind, chat, sessionId, taskId, messageId, role, at, hits, lastHitAt FROM ranked
        WHERE rn <= ${SNIPPETS_PER_CHAT}
        ORDER BY best, lastHitAt DESC, chat, rn
        LIMIT ?`
    )
    .all(
      smallGroup ? ftsQuery.replaceAll('*', '') : short || ftsQuery,
      limit * SNIPPETS_PER_CHAT
    ) as WorkChatHitRow[];
  if (rows.length === 0) return [];
  const terms = buildFtsTerms(query);
  const texts = new Map(
    (
      readSearchRows(
        db,
        `SELECT id, ${short ? 'substr(title, 1, 240)' : 'body'} AS text FROM message_search_content
          WHERE id IN (${rows.map(() => '?').join(', ')})`,
        rows.map((row) => row.id)
      ) as Array<{ id: number; text: string | null }>
    ).map(({ id, text }) => [id, short ? (text ?? '') : matchPreview(text ?? '', terms)])
  );
  const chats = new Map<string, ChatCandidate>();
  for (const row of rows) {
    const chat = chats.get(row.chat) ?? {
      kind: row.kind,
      sessionId: row.sessionId,
      taskId: row.taskId,
      hits: row.hits,
      lastHitAt: toTime(row.lastHitAt),
      snippets: [],
    };
    chat.snippets.push({
      match: 'exact',
      messageId: row.messageId,
      sessionId: row.sessionId,
      role: row.role,
      at: toTime(row.at),
      text: texts.get(row.id) ?? '',
    });
    chats.set(row.chat, chat);
  }
  return [...chats.values()];
}

export function searchWorkChats(
  db: BunDatabase,
  tables: { sessions: boolean; spaceTasks: boolean },
  query: string,
  limit: number,
  semantic?: { vector: Float32Array; model: string },
  kinds: readonly WorkChatKind[] = WORK_CHAT_KINDS,
  held?: HeldTurnVectors
): WorkChatMatch[] {
  const keyword = keywordWorkChats(db, tables, query, limit, kinds);
  const similar = semantic
    ? vectorWorkChats(db, tables, semantic.vector, semantic.model, limit, kinds, held)
    : [];
  return fuseWorkChats(keyword, similar).slice(0, limit);
}
