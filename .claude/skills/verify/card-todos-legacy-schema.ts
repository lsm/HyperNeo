import assert from 'node:assert/strict';
import { rebuildMigrationTable } from '../../../packages/daemon/src/storage/schema/rebuild-migration-table.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const db = new Database(process.argv[2]!, { create: false });
try {
  const { sql } = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'neo_questions'")
    .get() as { sql: string };
  const legacySql = sql.replace(
    /,\s*CHECK \(\(matter_id IS NULL\) <> \(session_id IS NULL\)\),\s*CHECK \(matter_id IS NOT NULL OR\s*\(todo_id IS NULL AND json_type\(todos\) = 'array' AND json_array_length\(todos\) = 0\)\)/,
    ''
  );
  assert.notEqual(legacySql, sql, 'The current schema has standalone question constraints');
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON');
  db.transaction(() => {
    rebuildMigrationTable(db, 'neo_questions', 'neo_questions_legacy', legacySql);
    db.exec('ALTER TABLE neo_questions DROP COLUMN session_id');
  })();
} finally {
  db.close();
}
