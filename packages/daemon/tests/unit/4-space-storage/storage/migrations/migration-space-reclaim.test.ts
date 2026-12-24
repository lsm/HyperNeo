import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database as BunDatabase } from '../../../../../src/storage/sqlite-compat';
import { runMigrations } from '../../../../../src/storage/schema/migrations';
import { reclaimPendingMigrationSpace } from '../../../../../src/storage/schema/migration-space-reclaim';

interface MessageRow {
  id: string;
  session_id: string;
  message_type: string;
  message_subtype: string | null;
  sdk_message: string;
  timestamp: string;
  send_status: string;
}

describe('migration space reclaim', () => {
  let db: BunDatabase | null = null;
  let testDir: string | null = null;

  afterEach(() => {
    db?.close();
    if (testDir) rmSync(testDir, { recursive: true, force: true });
  });

  test('retries and reclaims a rewrite without deleting rows', () => {
    testDir = join(tmpdir(), `migration-reclaim-${Date.now()}-${Math.random()}`);
    mkdirSync(testDir, { recursive: true });
    const dbPath = join(testDir, 'test.db');
    db = new BunDatabase(dbPath);
    db.exec(`
      PRAGMA page_size = 4096;
      PRAGMA auto_vacuum = NONE;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
    `);
    db.exec(
      readFileSync(new URL('./fixtures/schema-baseline/v0.41.0.sql', import.meta.url), 'utf8')
    );
    db.exec(
      `INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata)
       VALUES ('session', '', '', '', 'active', '{}', '{}')`
    );
    db.prepare(
      `INSERT INTO message_search_content (kind, source_id, title, body) VALUES (?, ?, ?, ?)`
    ).run('task', 'search-sentinel', 'Search sentinel', 'vacuum searchable needle');

    const insert = db.prepare(`
      INSERT INTO sdk_messages (
        id, session_id, message_type, message_subtype, sdk_message, timestamp, send_status
      ) VALUES (?, 'session', ?, ?, ?, ?, ?)
    `);
    for (let index = 0; index < 128; index++) {
      insert.run(
        `message-${String(index).padStart(3, '0')}`,
        index % 2 === 0 ? 'assistant' : 'user',
        index % 3 === 0 ? 'text' : null,
        JSON.stringify({ index, payload: `${index}:`.repeat(8_192) }),
        new Date(index * 1_000).toISOString(),
        index % 2 === 0 ? 'enqueued' : 'consumed'
      );
    }

    const mark = db.prepare(`INSERT INTO migration_markers (key, applied_at) VALUES (?, ?)`);
    mark.run('schema_baseline_space', 0);
    db.exec(`
      INSERT INTO migration_space_reclaims (migration_key, reclaimed_at)
      SELECT key, 1 FROM migration_markers
    `);

    const before = db
      .prepare(`
        SELECT id, session_id, message_type, message_subtype, sdk_message, timestamp, send_status
        FROM sdk_messages
        ORDER BY id
      `)
      .all() as MessageRow[];
    // Stands in for the pages a table rewrite leaves free.
    db.exec(`
      CREATE TABLE rewrite_leftover AS SELECT sdk_message FROM sdk_messages;
      DROP TABLE rewrite_leftover;
    `);
    const firstPending = runMigrations(db, () => {});
    expect(firstPending).toEqual([
      { migrationKey: 'migration_243' },
      { migrationKey: 'migration_246' },
      { migrationKey: 'migration_359' },
    ]);
    const afterRewrite = db
      .prepare(`
        SELECT id, session_id, message_type, message_subtype, sdk_message, timestamp, send_status
        FROM sdk_messages
        ORDER BY id
      `)
      .all();
    expect(afterRewrite).toEqual(before);

    db.close();
    db = null;
    db = new BunDatabase(dbPath);
    db.exec('PRAGMA foreign_keys = ON');

    const retryPending = runMigrations(db, () => {});
    expect(retryPending).toEqual(firstPending);
    const freelistBefore = db.prepare('PRAGMA main.freelist_count').get() as {
      freelist_count: number;
    };
    expect(freelistBefore.freelist_count).toBeGreaterThan(100);

    const reclaim = reclaimPendingMigrationSpace(db, retryPending);
    expect(reclaim).toEqual({
      kind: 'reclaimed',
      freelistBefore: freelistBefore.freelist_count,
      reclaimedMigrations: 3,
    });
    expect(db.prepare('PRAGMA main.freelist_count').get()).toEqual(freelistBefore);
    expect(
      db
        .prepare(
          `SELECT migration_key FROM migration_space_reclaims WHERE migration_key IN ('migration_243', 'migration_246', 'migration_359') ORDER BY migration_key`
        )
        .all()
    ).toEqual([
      { migration_key: 'migration_243' },
      { migration_key: 'migration_246' },
      { migration_key: 'migration_359' },
    ]);
    expect(
      db
        .prepare(`
          SELECT msc.source_id
          FROM message_search_fts
          JOIN message_search_content msc ON msc.id = message_search_fts.rowid
          WHERE message_search_fts MATCH ?
        `)
        .all('needle')
    ).toEqual([{ source_id: 'search-sentinel' }]);
    expect(
      db
        .prepare(`
          SELECT id, session_id, message_type, message_subtype, sdk_message, timestamp, send_status
          FROM sdk_messages
          ORDER BY id
        `)
        .all()
    ).toEqual(before);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(runMigrations(db, () => {})).toEqual([]);

    db.prepare(`DELETE FROM migration_space_reclaims WHERE migration_key = ?`).run('migration_359');
    expect(runMigrations(db, () => {})).toEqual([{ migrationKey: 'migration_359' }]);
    const freelistAfterSkip = db.prepare('PRAGMA main.freelist_count').get() as {
      freelist_count: number;
    };
    const reclaimWithoutVacuum = reclaimPendingMigrationSpace(db, [
      { migrationKey: 'migration_359' },
    ]);
    expect(reclaimWithoutVacuum).toEqual({
      kind: 'reclaimed',
      freelistBefore: freelistAfterSkip.freelist_count,
      reclaimedMigrations: 1,
    });
    expect(db.prepare('PRAGMA main.freelist_count').get()).toEqual(freelistAfterSkip);
  });
});
