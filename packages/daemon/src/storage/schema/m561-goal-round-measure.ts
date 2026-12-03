import type { Database } from '../sqlite-compat.ts';

export function runMigration561(db: Database): void {
  db.exec(`ALTER TABLE goal_rounds ADD COLUMN measure TEXT;
    ALTER TABLE goal_rounds ADD COLUMN wait_until INTEGER;
    ALTER TABLE goal_questions ADD COLUMN purpose TEXT;
    ALTER TABLE goal_questions ADD COLUMN round_id TEXT REFERENCES goal_rounds(id) ON DELETE SET NULL;`);
}
