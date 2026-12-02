import type { Database } from '../sqlite-compat.ts';

export function runMigration556(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(neo_todos)').all() as { name: string }[];
  if (columns.some(({ name }) => name === 'remaining_json')) return;
  db.transaction(() =>
    db.exec(`ALTER TABLE neo_todos ADD COLUMN remaining_json TEXT;
    UPDATE neo_todos SET remaining_json = '{"legacy":true}'`)
  )();
}
