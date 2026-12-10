import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration583 = (
  superpipe({})('database.migrate.neo-publication-reply-index') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.exec(`CREATE INDEX IF NOT EXISTS idx_neo_publications_replies
        ON neo_publications(conversation_id, json_extract(payload_json, '$.replyTo'),
          json_extract(payload_json, '$.workOn'))
        WHERE json_extract(payload_json, '$.replyTo') IS NOT NULL`),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
