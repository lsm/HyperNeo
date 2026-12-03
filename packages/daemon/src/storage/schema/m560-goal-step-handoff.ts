import type { Database } from '../sqlite-compat.ts';

export function runMigration560(db: Database): void {
  db.exec('ALTER TABLE goal_steps ADD COLUMN filed_handoff TEXT');
}
