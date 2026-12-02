import type { Database } from '../sqlite-compat.ts';

export function runMigration557(db: Database): void {
  const has = (table: string, column: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
      ({ name }) => name === column
    );
  if (!has('neo_asks', 'source_plan')) db.exec('ALTER TABLE neo_asks ADD COLUMN source_plan TEXT');
  if (!has('goal_steps', 'plan'))
    db.exec('ALTER TABLE goal_steps ADD COLUMN plan INTEGER NOT NULL DEFAULT 0');
}
