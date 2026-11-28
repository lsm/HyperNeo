import type { Database } from '../sqlite-compat.ts';

export function runMigration545(db: Database): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('neo_todos') WHERE name = 'revision'").get())
    db.exec('ALTER TABLE neo_todos ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
}
