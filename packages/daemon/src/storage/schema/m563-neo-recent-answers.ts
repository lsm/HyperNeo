import type { Database } from '../sqlite-compat.ts';

export function runMigration563(db: Database): void {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_neo_questions_recent_answers
    ON neo_questions(answered_at DESC, id DESC) WHERE answered_by IS NOT NULL`);
}
