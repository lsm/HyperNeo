import type { Database } from '../sqlite-compat.ts';

export function runMigration553(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(neo_session_messages)').all() as {
    name: string;
  }[];
  if (!columns.length || columns.some((column) => column.name === 'report_kind')) return;
  db.exec(
    `ALTER TABLE neo_session_messages ADD COLUMN report_kind TEXT
     CHECK (report_kind IN ('done', 'blocked', 'question', 'failed'))`
  );
}
