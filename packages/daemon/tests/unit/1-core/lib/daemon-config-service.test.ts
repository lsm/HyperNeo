import { describe, expect, test } from 'bun:test';
import { createTables } from '../../../../src/storage/schema/index.ts';
import { runMigration222 } from '../../../../src/storage/schema/m222-daemon-config.ts';
import { Database as BunDatabase } from '../../../../src/storage/sqlite-compat';

function createDb(): BunDatabase {
  const db = new BunDatabase(':memory:');
  runMigration222(db);
  return db;
}
describe('migration 222 — daemon_config table', () => {
  test('creates a single-row table enforced by CHECK', () => {
    const db = createDb();
    db.exec(`INSERT INTO daemon_config (id, config_json, updated_at) VALUES (1, '{}', 1)`);
    expect(() => {
      db.exec(`INSERT INTO daemon_config (id, config_json, updated_at) VALUES (2, '{}', 1)`);
    }).toThrow();
    db.close();
  });

  test('is idempotent', () => {
    const db = new BunDatabase(':memory:');
    runMigration222(db);
    runMigration222(db);
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'daemon_config'`
      )
      .get() as { n: number };
    expect(row.n).toBe(1);
    db.close();
  });

  test('table exists in the canonical schema', () => {
    const db = new BunDatabase(':memory:');
    createTables(db);
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'daemon_config'`
      )
      .get() as { n: number };
    expect(row.n).toBe(1);
    db.close();
  });
});
