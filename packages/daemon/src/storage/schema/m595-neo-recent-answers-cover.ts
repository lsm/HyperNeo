import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration595 = (
  superpipe({})('database.migrate.neo-recent-answers-cover') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.transaction(() =>
        db.exec(`DROP INDEX IF EXISTS idx_neo_questions_recent_answers;
          CREATE INDEX idx_neo_questions_recent_answers
          ON neo_questions(answered_at DESC, id DESC, matter_id, session_id)
          WHERE answered_by IS NOT NULL`)
      )(),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
