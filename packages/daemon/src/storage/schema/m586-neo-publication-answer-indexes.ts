import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration586 = (
  superpipe({})('database.migrate.neo-publication-answer-indexes') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.transaction(() =>
        db.exec(`DROP INDEX IF EXISTS idx_neo_publications_replies;
        CREATE INDEX idx_neo_publications_replies
          ON neo_publications(conversation_id, json_extract(payload_json, '$.replyTo'),
            json_extract(payload_json, '$.workOn'), json_extract(payload_json, '$.publishedBy'))
          WHERE json_extract(payload_json, '$.replyTo') IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_neo_publications_card_replies
          ON neo_publications(json_extract(payload_json, '$.cardReply.sourceMessageIds'),
            json_extract(payload_json, '$.publishedBy'))
          WHERE json_extract(payload_json, '$.cardReply.sourceMessageIds') IS NOT NULL`)
      )(),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
