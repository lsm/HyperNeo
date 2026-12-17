import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration592 = (
  superpipe({})('database.migrate.neo-ask-retry-index') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.exec(`CREATE INDEX IF NOT EXISTS idx_neo_conversation_asks_retry_of
        ON neo_conversation_asks(conversation_id, json_extract(payload_json, '$.retryOf'))
        WHERE json_extract(payload_json, '$.retryOf') IS NOT NULL`),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
