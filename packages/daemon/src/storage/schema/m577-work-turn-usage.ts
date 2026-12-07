import type { Database } from '../sqlite-compat.ts';

export function runMigration577(db: Database): void {
  db.exec(
    'ALTER TABLE work_turns ADD COLUMN usage TEXT CHECK (usage IS NULL OR json_valid(usage))'
  );
}
