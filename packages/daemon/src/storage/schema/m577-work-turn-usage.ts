import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration577 = (superpipe({})('database.migrate.work-turn-usage') as PipelineAPI)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.exec(
        'ALTER TABLE work_turns ADD COLUMN usage TEXT CHECK (usage IS NULL OR json_valid(usage))'
      ),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
