import { defineDbOp } from './db-gateway/db-op.ts';
import type { Database as BunDatabase } from './sqlite-compat.ts';
import { embeddedRange } from './turn-vectors.ts';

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
