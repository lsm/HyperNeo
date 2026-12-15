import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration592 = (
  superpipe({})('database.migrate.session-native-id-indexes') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_sdk_session_id
          ON sessions(sdk_session_id) WHERE sdk_session_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_sessions_acp_session_id
          ON sessions(acp_session_id) WHERE acp_session_id IS NOT NULL`),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
