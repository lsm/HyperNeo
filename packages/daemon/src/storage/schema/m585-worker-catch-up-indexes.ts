import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration585 = (
  superpipe({})('database.migrate.worker-catch-up-indexes') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.exec(`CREATE INDEX IF NOT EXISTS idx_work_delivery_inputs_notice
        ON work_delivery_inputs(json_extract(target, '$.noticeTodoId'))
        WHERE json_extract(target, '$.noticeTodoId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_neo_todos_finished
        ON neo_todos(COALESCE(finished_at, updated_at))`),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
