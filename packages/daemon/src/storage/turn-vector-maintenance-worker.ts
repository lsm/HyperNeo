import { defineDbOp } from './db-gateway/db-op.ts';
import type { Database as BunDatabase } from './sqlite-compat.ts';
import { ELIGIBLE_TURN, embeddedRange } from './turn-vectors.ts';

export const mayHavePendingTurnVectors = defineDbOp({
  name: 'turn-vector.mayHavePending',
  mode: 'read',
  run(db: BunDatabase, { model, dimensions }: { model: string; dimensions: number }) {
    const { low, high } = embeddedRange(db, model, dimensions);
    const eligible = `SELECT 1 FROM message_search_content WHERE ${ELIGIBLE_TURN}`;
    if (low === null || high === null) return Boolean(db.prepare(`${eligible} LIMIT 1`).get());
    return Boolean(
      db.prepare(`${eligible} AND id > ? UNION ALL ${eligible} AND id < ? LIMIT 1`).get(high, low)
    );
  },
});
