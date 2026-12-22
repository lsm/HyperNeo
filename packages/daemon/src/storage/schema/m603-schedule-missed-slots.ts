import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration603 = (
  superpipe({})('database.migrate.schedule-missed-slots') as PipelineAPI
)
  .input('db')
  .pipe(
    (db: Database) =>
      db.exec(
        'ALTER TABLE session_schedule_runs ADD COLUMN missed_slots INTEGER; ALTER TABLE session_schedule_runs ADD COLUMN missed_lower_bound INTEGER'
      ),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
