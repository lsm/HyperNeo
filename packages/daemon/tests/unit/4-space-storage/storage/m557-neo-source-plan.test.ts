import { describe, expect, test } from 'bun:test';
import { runMigration557 } from '../../../../src/storage/schema/m557-neo-source-plan.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

describe('migration 557: source plans and plan steps', () => {
  test('adds both columns empty and a repeat run changes nothing', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      db.exec(`ALTER TABLE neo_matters RENAME TO neo_asks;
        ALTER TABLE neo_asks DROP COLUMN source_plan;
        CREATE TABLE goal_steps (id TEXT PRIMARY KEY);
        INSERT INTO neo_asks (id, session_id, title, request, created_at, updated_at)
        VALUES ('ask', 'session', 'Ask', 'Request', 1, 1);`);
      runMigration557(db);
      runMigration557(db);
      expect(db.prepare('SELECT source_plan AS sourcePlan FROM neo_asks').all()).toEqual([
        { sourcePlan: null },
      ]);
      const columns = db.prepare('PRAGMA table_info(goal_steps)').all() as {
        name: string;
        dflt_value: string;
      }[];
      expect(
        columns.filter(({ name }) => name === 'plan').map((column) => column.dflt_value)
      ).toEqual(['0']);
    } finally {
      db.close();
    }
  });
});
