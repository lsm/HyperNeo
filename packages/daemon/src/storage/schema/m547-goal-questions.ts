import type { Database } from '../sqlite-compat.ts';

export function runMigration547(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS goal_questions (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES neo_goals(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    asked_at INTEGER NOT NULL,
    answered_at INTEGER,
    answer TEXT
  )`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('neo_goals') WHERE name = 'sink'").get())
    db.exec('ALTER TABLE neo_goals ADD COLUMN sink TEXT');
}
