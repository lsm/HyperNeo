import { describe, expect, test } from 'bun:test';
import { runMigration570 } from '../../../../../src/storage/schema/m570-neo-todo-delivery-scope.ts';
import { Database } from '../../../../../src/storage/sqlite-compat.ts';

describe('runMigration570', () => {
  test('adds the delivery_scope column once, leaves existing todos unscoped and rejects other values', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE neo_todos (id TEXT PRIMARY KEY, title TEXT NOT NULL);
      INSERT INTO neo_todos VALUES ('todo-1', 'Write the plan');
    `);
    runMigration570(db);
    runMigration570(db);
    expect(db.prepare('SELECT id, delivery_scope FROM neo_todos').all()).toEqual([
      { id: 'todo-1', delivery_scope: null },
    ]);
    db.exec("UPDATE neo_todos SET delivery_scope = 'design'");
    expect(() => db.exec("UPDATE neo_todos SET delivery_scope = 'later'")).toThrow();
    db.close();
  });

  test('leaves a database without the neo_todos table untouched', () => {
    const db = new Database(':memory:');
    runMigration570(db);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'neo_todos'").all()).toEqual([]);
    db.close();
  });
});
