import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration590 = (superpipe({})('database.migrate.release-kept-index') as PipelineAPI)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.exec(`CREATE INDEX IF NOT EXISTS idx_pack_facts_release_kept
        ON pack_facts(todo_id) WHERE pack = 'core' AND key = 'release_kept'`),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
