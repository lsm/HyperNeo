import type { Database } from '../sqlite-compat.ts';

const columnTypes = { question: 'TEXT', question_wait: 'INTEGER' } as const;

export function addNeoSessionSeenColumn(db: Database, name: keyof typeof columnTypes): void {
  const columns = db.prepare('PRAGMA table_info(neo_session_seen)').all() as { name: string }[];
  if (!columns.length || columns.some((column) => column.name === name)) return;
  db.exec(`ALTER TABLE neo_session_seen ADD COLUMN ${name} ${columnTypes[name]}`);
}

export function runMigration483(db: Database): void {
  addNeoSessionSeenColumn(db, 'question');
}
