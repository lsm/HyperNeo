import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration599 = (
  superpipe({})('database.migrate.schedule-run-period') as PipelineAPI
)
  .input('db')
  .pipe(
    (db: Database) => db.exec('ALTER TABLE session_schedule_runs ADD COLUMN period_at INTEGER'),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
