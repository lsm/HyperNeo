import { expect, test } from 'bun:test';
import { runMigration605 } from '../../../../src/storage/schema/m605-matter-done-when.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

test('migration 605 leaves existing matters without a goal', () => {
  const db = new Database(':memory:');
  try {
    runMigrations(db, () => {});
    createTables(db);
    db.exec(`ALTER TABLE neo_matters DROP COLUMN done_when;
      INSERT INTO neo_matters (id, session_id, title, request, created_at, updated_at)
      VALUES ('ask', 'session', 'Ask', 'Request', 1, 1);`);
    runMigration605(db);
    expect(db.prepare('SELECT done_when AS doneWhen FROM neo_matters').all()).toEqual([
      { doneWhen: null },
    ]);
  } finally {
    db.close();
  }
});
