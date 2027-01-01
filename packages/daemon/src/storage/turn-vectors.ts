import { defineDbOp, defineRepositoryOp } from './db-gateway/db-op.ts';
import type { Database as BunDatabase } from './sqlite-compat.ts';

const MIN_TURN_CHARS = 20;
const TURN_EMBED_CHARS = 2_000;
const ELIGIBLE_TURN = `kind IN ('message', 'codex', 'claude') AND message_type IN ('user', 'assistant')
  AND length(body) >= ${MIN_TURN_CHARS}`;

export interface PendingTurn {
  id: number;
  text: string;
  bodyLength: number;
}

function embeddedRange(
  db: BunDatabase,
  model: string,
  dimensions: number
): { low: number | null; high: number | null } {
  const embedded = 'FROM message_search_vectors WHERE model = ? AND dimensions = ?';
  return db
    .prepare(
      `SELECT (SELECT MIN(content_id) ${embedded}) AS low,
              (SELECT MAX(content_id) ${embedded}) AS high`
    )
    .get(model, dimensions, model, dimensions) as { low: number | null; high: number | null };
}

export function readPendingTurns(
  db: BunDatabase,
  model: string,
  dimensions: number,
  limit: number
): PendingTurn[] {
  const select = `SELECT id, substr(body, 1, ${TURN_EMBED_CHARS}) AS text, length(body) AS bodyLength
    FROM message_search_content WHERE ${ELIGIBLE_TURN}`;
  const { low, high } = embeddedRange(db, model, dimensions);
  if (high === null || low === null) {
    return db.prepare(`${select} ORDER BY id DESC LIMIT ?`).all(limit) as PendingTurn[];
  }
  const fresh = db
    .prepare(`${select} AND id > ? ORDER BY id ASC LIMIT ?`)
    .all(high, limit) as PendingTurn[];
  if (fresh.length > 0) return fresh;
  return db
    .prepare(`${select} AND id < ? ORDER BY id DESC LIMIT ?`)
    .all(low, limit) as PendingTurn[];
}

export function countPendingTurns(db: BunDatabase, model: string, dimensions: number): number {
  const { low, high } = embeddedRange(db, model, dimensions);
  const where = low === null || high === null ? '' : 'AND (id > ? OR id < ?)';
  const bounds = low === null || high === null ? [] : [high, low];
  const row = db
    .prepare(
      `SELECT COUNT(*) AS pending FROM message_search_content WHERE ${ELIGIBLE_TURN} ${where}`
    )
    .get(...bounds) as { pending: number } | undefined;
  return row?.pending ?? 0;
}

export const mayHavePendingTurnVectors = defineDbOp({
  name: 'turn-vector.mayHavePending',
  mode: 'read',
  run(db: BunDatabase, { model, dimensions }: { model: string; dimensions: number }) {
    const bounds = db
      .prepare(`SELECT
      (SELECT MIN(id) FROM message_search_content) AS first,
      (SELECT MAX(id) FROM message_search_content) AS last`)
      .get() as {
      first: number | null;
      last: number | null;
    };
    if (bounds.first === null || bounds.last === null) return false;
    const { low, high } = embeddedRange(db, model, dimensions);
    return low === null || high === null || bounds.first < low || bounds.last > high;
  },
});

export function saveTurnVector(
  db: BunDatabase,
  turn: Pick<PendingTurn, 'id' | 'bodyLength'>,
  model: string,
  vector: Float32Array,
  now: number
): void {
  db.prepare(
    `INSERT INTO message_search_vectors (content_id, model, dimensions, embedding, embedded_at)
     SELECT ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM message_search_content WHERE id = ? AND length(body) = ?)
     ON CONFLICT(content_id) DO UPDATE SET model = excluded.model,
       dimensions = excluded.dimensions, embedding = excluded.embedding,
       embedded_at = excluded.embedded_at`
  ).run(
    turn.id,
    model,
    vector.length,
    Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength),
    now,
    turn.id,
    turn.bodyLength
  );
}

class TurnVectorWriter {
  constructor(private readonly db: BunDatabase) {}

  save({
    turn,
    model,
    vector,
    now,
  }: {
    turn: Pick<PendingTurn, 'id' | 'bodyLength'>;
    model: string;
    vector: Float32Array;
    now: number;
  }): void {
    saveTurnVector(this.db, turn, model, vector, now);
  }
}

export const turnVectorWrites = defineRepositoryOp('turn-vector.save', 'write', TurnVectorWriter, [
  'save',
] as const);
