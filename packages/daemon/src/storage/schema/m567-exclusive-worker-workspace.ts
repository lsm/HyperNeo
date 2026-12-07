import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration567 = (
  superpipe({})('database.migrate.exclusive-worker-workspace') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) => db.prepare('PRAGMA table_info(work_started_sessions)').all(),
    'db',
    'columns'
  )
  .pipe(
    (columns: { name: string }[]) => !columns.some(({ name }) => name === 'exclusive_workspace'),
    'columns',
    'needed'
  )
  .pipe(
    (needed: boolean, db: Database) => {
      if (needed) db.exec('ALTER TABLE work_started_sessions ADD COLUMN exclusive_workspace TEXT');
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_work_started_exclusive_folder
      ON work_started_sessions (folder) WHERE exclusive_workspace IS NOT NULL`);
    },
    ['needed', 'db'],
    'done'
  )
  .end('done') as (db: Database) => void;
