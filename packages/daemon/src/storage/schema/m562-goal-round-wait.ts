import type { Database } from '../sqlite-compat.ts';

export function runMigration562(db: Database): void {
  db.exec('ALTER TABLE goal_rounds ADD COLUMN wait_until INTEGER');
}
