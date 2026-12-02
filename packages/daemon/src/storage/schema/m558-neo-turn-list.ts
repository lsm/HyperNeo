import type { Database } from '../sqlite-compat.ts';

export function runMigration558(db: Database): void {
  db.exec(
    'CREATE TABLE IF NOT EXISTS neo_turn_list (id INTEGER PRIMARY KEY CHECK (id = 1), shown_at INTEGER NOT NULL)'
  );
}
