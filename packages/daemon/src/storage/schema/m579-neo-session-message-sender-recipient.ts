import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration579 = (
  superpipe({})('database.migrate.neo-session-message-sender-recipient') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.exec(`CREATE INDEX IF NOT EXISTS idx_neo_session_messages_sender_recipient
      ON neo_session_messages(to_session, from_session)`),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
