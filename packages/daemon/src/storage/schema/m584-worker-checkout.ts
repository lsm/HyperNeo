import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration584 = (superpipe({})('database.migrate.worker-checkout') as PipelineAPI)
  .input(['db'])
  .pipe(
    (db: Database) => db.prepare('PRAGMA table_info(work_started_sessions)').all(),
    'db',
    'columns'
  )
  .pipe(
    (columns: { name: string }[], db: Database) => {
      if (!columns.some(({ name }) => name === 'checkout'))
        db.exec('ALTER TABLE work_started_sessions ADD COLUMN checkout TEXT');
    },
    ['columns', 'db'],
    'done'
  )
  .end('done') as (db: Database) => void;
