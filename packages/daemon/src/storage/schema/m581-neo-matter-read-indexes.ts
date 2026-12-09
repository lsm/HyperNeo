import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration581 = (
  superpipe({})('database.migrate.neo-matter-read-indexes') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.exec(`CREATE INDEX IF NOT EXISTS idx_neo_matters_open
        ON neo_matters(status) WHERE status = 'open';
        CREATE INDEX IF NOT EXISTS idx_neo_matters_parent
        ON neo_matters(parent_id) WHERE parent_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_neo_matters_recent
        ON neo_matters(updated_at, id)`),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
