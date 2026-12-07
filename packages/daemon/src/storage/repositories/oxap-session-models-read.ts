import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

class OxapSessionModelsReader {
  constructor(private readonly db: Database) {}

  models(harness: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT json_extract(config, '$.model') AS model FROM sessions
         WHERE json_valid(config)
           AND json_extract(config, '$.harness') = ?
           AND json_type(config, '$.model') = 'text'`
      )
      .all(harness) as Array<{ model: string }>;
    return rows.map((row) => row.model);
  }
}

export const oxapSessionModelReads = defineRepositoryOp(
  'oxap.session.models.read',
  'read',
  OxapSessionModelsReader,
  ['models'] as const
);
