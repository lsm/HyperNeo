import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration591 = (
  superpipe({})('database.migrate.ledger-owner-indexes') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.exec(`CREATE INDEX IF NOT EXISTS idx_pack_facts_worker_reuse
          ON pack_facts(todo_id) WHERE pack = 'core' AND key = 'worker_reuse';
        CREATE INDEX IF NOT EXISTS idx_neo_todos_check_urls
          ON neo_todos(id, state, started_at, json_extract(check_json, '$.params.urls'))
          WHERE json_extract(check_json, '$.params.urls') IS NOT NULL`),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
