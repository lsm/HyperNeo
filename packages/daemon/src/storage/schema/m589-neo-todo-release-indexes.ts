import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration589 = (
  superpipe({})('database.migrate.neo-todo-release-indexes') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.exec(`CREATE INDEX IF NOT EXISTS idx_neo_todos_state_times
          ON neo_todos(state, updated_at, finished_at, id);
        CREATE INDEX IF NOT EXISTS idx_neo_todos_named_session
          ON neo_todos(id) WHERE json_extract(named, '$.session') IS NOT NULL`),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
