import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration563 = (superpipe({})('database.migrate.neo-recent-answers') as PipelineAPI)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.exec(`CREATE INDEX IF NOT EXISTS idx_neo_questions_recent_answers
        ON neo_questions(answered_at DESC, id DESC) WHERE answered_by IS NOT NULL`),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
