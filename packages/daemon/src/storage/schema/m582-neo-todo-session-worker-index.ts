import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration582 = (
  superpipe({})('database.migrate.neo-todo-session-worker-index') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.exec(`CREATE INDEX IF NOT EXISTS idx_neo_todo_sessions_worker
        ON neo_todo_sessions(json_extract(ref, '$.adapter'), json_extract(ref, '$.id'))`),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
