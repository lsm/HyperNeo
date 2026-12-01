import type { Database } from '../sqlite-compat.ts';

export function runMigration553(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(neo_questions)').all() as { name: string }[];
  if (columns.length && !columns.some((column) => column.name === 'archive_json'))
    db.exec(
      'ALTER TABLE neo_questions ADD COLUMN archive_json TEXT CHECK (archive_json IS NULL OR json_valid(archive_json))'
    );
}
