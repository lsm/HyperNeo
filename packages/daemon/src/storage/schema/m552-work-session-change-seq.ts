import type { Database } from '../sqlite-compat.ts';

export function runMigration552(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(work_sessions)').all() as { name: string }[];
  if (!columns.some((column) => column.name === 'archived'))
    db.exec('ALTER TABLE work_sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
  if (!columns.some((column) => column.name === 'change_seq'))
    db.exec('ALTER TABLE work_sessions ADD COLUMN change_seq INTEGER');
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_work_sessions_change_seq ON work_sessions(change_seq)'
  );
}
