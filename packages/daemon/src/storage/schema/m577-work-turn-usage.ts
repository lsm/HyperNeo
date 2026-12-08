import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration577 = (superpipe({})('database.migrate.work-turn-usage') as PipelineAPI)
  .input(['db'])
  .pipe(
    (db: Database) => db.prepare('PRAGMA table_info(work_turns)').all() as { name: string }[],
    'db',
    'columns'
  )
  .pipe(
    (columns: { name: string }[]) => !columns.some(({ name }) => name === 'usage'),
    'columns',
    'needed'
  )
  .pipe(
    (needed: boolean, db: Database) => {
      if (needed)
        db.exec(
          'ALTER TABLE work_turns ADD COLUMN usage TEXT CHECK (usage IS NULL OR json_valid(usage))'
        );
    },
    ['needed', 'db'],
    'done'
  )
  .end('done') as (db: Database) => void;
