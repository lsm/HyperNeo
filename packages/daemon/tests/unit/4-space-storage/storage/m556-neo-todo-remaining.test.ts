import { describe, expect, test } from 'bun:test';
import { runMigration556 } from '../../../../src/storage/schema/m556-neo-todo-remaining.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

describe('migration 556: todo remaining reports', () => {
  test('existing todos become legacy, new todos start empty, and a repeat run changes nothing', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      db.exec(`ALTER TABLE neo_todos DROP COLUMN remaining_json;
        INSERT INTO neo_matters (id, session_id, title, request, created_at, updated_at)
        VALUES ('ask', 'session', 'Ask', 'Request', 1, 1);
        INSERT INTO neo_todos (id, matter_id, position, title, done_when, created_at, updated_at)
        VALUES ('old', 'ask', 0, 'Old', 'Complete', 1, 1);`);

      runMigration556(db);
      db.exec(`INSERT INTO neo_todos (id, matter_id, position, title, done_when, created_at, updated_at)
        VALUES ('new', 'ask', 1, 'New', 'Complete', 2, 2)`);
      runMigration556(db);

      expect(
        db.prepare('SELECT id, remaining_json AS remaining FROM neo_todos ORDER BY id').all()
      ).toEqual([
        { id: 'new', remaining: null },
        { id: 'old', remaining: '{"legacy":true}' },
      ]);
    } finally {
      db.close();
    }
  });
});
