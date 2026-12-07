import type { Database } from '../sqlite-compat.ts';

export function runMigration549(db: Database): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('neo_goals') WHERE name = 'planner'").get())
    db.exec('ALTER TABLE neo_goals ADD COLUMN planner TEXT');
}
