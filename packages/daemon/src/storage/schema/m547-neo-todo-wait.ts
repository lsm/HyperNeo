import type { Database } from '../sqlite-compat.ts';

export function runMigration547(db: Database): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('neo_todos') WHERE name = 'wait_json'").get())
    db.exec('ALTER TABLE neo_todos ADD COLUMN wait_json TEXT');
}
