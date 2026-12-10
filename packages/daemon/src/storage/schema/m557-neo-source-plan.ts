import type { Database } from '../sqlite-compat.ts';

export function runMigration557(db: Database): void {
  const add = (table: string, column: string, type: string) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (columns.length && !columns.some(({ name }) => name === column))
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  };
  add('neo_asks', 'source_plan', 'TEXT');
  add('goal_steps', 'plan', 'INTEGER NOT NULL DEFAULT 0');
}
