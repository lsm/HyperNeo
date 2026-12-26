import { describe, expect, test } from 'bun:test';
import { vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Database } from '../../../../../src/storage/sqlite-compat.ts';
import { runMigration608 } from '../../../../../src/storage/schema/m608-neo-proposal-done-when.ts';
import {
  configureMessageSearchFts,
  createTables,
  runMigrations,
} from '../../../../../src/storage/schema/index.ts';
import { createSpaceGitHubTables } from '../../../../../../space/src/storage/schema/space-github.ts';
import { humanSessionColumnsPredicate } from '../../../../../src/storage/schema/session-counters.ts';

const BASE_V041_GITHUB_FRESH_DDL = [
  `CREATE TABLE space_github_watched_repos (
			id TEXT PRIMARY KEY,
			space_id TEXT NOT NULL,
			owner TEXT NOT NULL,
			repo TEXT NOT NULL,
			enabled INTEGER NOT NULL DEFAULT 1,
			webhook_enabled INTEGER NOT NULL DEFAULT 1,
			polling_enabled INTEGER NOT NULL DEFAULT 0,
			webhook_secret TEXT,
			last_webhook_at INTEGER,
			last_poll_at INTEGER,
			poll_cursor TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL, webhook_remote_id INTEGER, webhook_url TEXT, webhook_auto_registered INTEGER NOT NULL DEFAULT 0, webhook_active INTEGER, webhook_last_checked_at INTEGER, webhook_last_error TEXT, webhook_configured_at INTEGER,
			UNIQUE(space_id, owner, repo)
		)`,
  `CREATE TABLE space_github_events (
			id TEXT PRIMARY KEY,
			space_id TEXT NOT NULL,
			task_id TEXT,
			source TEXT NOT NULL CHECK(source IN ('webhook', 'polling')),
			delivery_id TEXT NOT NULL,
			event_type TEXT NOT NULL,
			action TEXT NOT NULL,
			repo_owner TEXT NOT NULL,
			repo_name TEXT NOT NULL,
			pr_number INTEGER NOT NULL,
			pr_url TEXT NOT NULL,
			actor TEXT NOT NULL,
			actor_type TEXT NOT NULL,
			body TEXT NOT NULL DEFAULT '',
			summary TEXT NOT NULL DEFAULT '',
			external_url TEXT NOT NULL DEFAULT '',
			external_id TEXT NOT NULL DEFAULT '',
			occurred_at INTEGER NOT NULL,
			dedupe_key TEXT NOT NULL,
			raw_payload TEXT NOT NULL,
			state TEXT NOT NULL DEFAULT 'received' CHECK(state IN ('received', 'processed', 'ignored', 'ambiguous', 'routed', 'delivered', 'failed')),
			matched_by TEXT,
			confidence TEXT,
			route_note TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			UNIQUE(space_id, dedupe_key)
		)`,
];

interface SchemaObject {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

function sqlTokens(sql: string): string[] {
  return (
    sql.match(
      /'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\r\n]*|\/\*[\s\S]*?\*\/|[A-Za-z_][A-Za-z_0-9]*|[^\s]/g
    ) ?? []
  )
    .filter((token) => !token.startsWith('--') && !token.startsWith('/*'))
    .map((token) => (/^"[A-Za-z_][A-Za-z_0-9]*"$/.test(token) ? token.slice(1, -1) : token));
}

function fullSchema(db: Database): unknown {
  const objects = db
    .prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`
    )
    .all() as SchemaObject[];
  return objects.map((object) => ({
    ...object,
    sql: object.sql === null ? null : sqlTokens(object.sql),
    columns:
      object.type === 'table'
        ? db.prepare('SELECT * FROM pragma_table_xinfo(?) ORDER BY cid').all(object.name)
        : [],
    foreignKeys:
      object.type === 'table'
        ? db.prepare('SELECT * FROM pragma_foreign_key_list(?) ORDER BY id, seq').all(object.name)
        : [],
    indexes:
      object.type === 'table'
        ? (
            db
              .prepare(
                'SELECT name, "unique", origin, partial FROM pragma_index_list(?) ORDER BY name'
              )
              .all(object.name) as { name: string }[]
          ).map((index) => ({
            ...index,
            columns: db
              .prepare('SELECT * FROM pragma_index_xinfo(?) ORDER BY seqno')
              .all(index.name),
          }))
        : [],
  }));
}

function migrate(db: Database): void {
  runMigrations(db, () => {});
  createTables(db);
  configureMessageSearchFts(db);
}

function insertSession(db: Database, id: string, type: string): void {
  db.prepare(
    `INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata, type) VALUES (?, '', '', '', 'active', '{}', '{}', ?)`
  ).run(id, type);
}

describe('database schema equivalence', () => {
  const fixture = (name: string) =>
    readFileSync(new URL(`./fixtures/schema-baseline/${name}`, import.meta.url), 'utf8');

  async function schemaWithSpaceOff() {
    vi.resetModules();
    const schema = await import('../../../../../src/storage/schema/index.ts');
    return (db: Database) => {
      schema.runMigrations(db, () => {});
      schema.createTables(db);
      schema.configureMessageSearchFts(db);
    };
  }

  const PROJECTION = /^(idx_)?task_message_(rows|bodies)/;

  function withoutTaskMessageRows(schema: unknown): unknown {
    const kept = (schema as SchemaObject[]).filter(({ name }) => !PROJECTION.test(name));
    expect((schema as SchemaObject[]).length - kept.length).toBe(9);
    return kept;
  }

  function compareWithRelease(
    name: string,
    start = migrate,
    freshSchema: (released: unknown) => unknown = (released) => released
  ): void {
    const release = new Database(':memory:');
    const upgraded = new Database(':memory:');
    const fresh = new Database(':memory:');
    try {
      release.exec(fixture(name));
      runMigration608(release);
      const expected = fullSchema(release);
      for (const db of [fresh, upgraded]) db.exec('PRAGMA foreign_keys = ON');
      upgraded.exec(fixture(name));
      for (const [db, schema] of [
        [fresh, freshSchema(expected)],
        [upgraded, expected],
      ] as const) {
        start(db);
        expect(fullSchema(db)).toEqual(schema);
        start(db);
        expect(fullSchema(db)).toEqual(schema);
      }
    } finally {
      for (const db of [release, upgraded, fresh]) db.close();
    }
  }

  test('with Space off, an upgrade keeps the v0.77.0 schema and a fresh database lacks only the task message rows', async () => {
    compareWithRelease('v0.77.0.sql', await schemaWithSpaceOff(), withoutTaskMessageRows);
  });

  test('a fresh database starts with GitHub events on and every released migration marked', () => {
    const db = new Database(':memory:');
    try {
      let backups = 0;
      runMigrations(db, () => backups++);
      expect(backups).toBe(1);
      runMigrations(db, () => backups++);
      expect(backups).toBe(1);
      const released = [...fixture('v0.77.0.sql').matchAll(/VALUES \('(migration_\w+)', 1\)/g)].map(
        (match) => match[1]
      );
      const marked = new Set(
        (db.prepare('SELECT key FROM migration_markers').all() as { key: string }[]).map(
          ({ key }) => key
        )
      );
      expect(released.length).toBeGreaterThan(500);
      expect(released.filter((key) => !marked.has(key))).toEqual([]);
      expect(
        db
          .prepare(
            'SELECT source, globally_enabled, capabilities_json FROM external_event_extension_configs'
          )
          .get()
      ).toEqual({
        source: 'github',
        globally_enabled: 1,
        capabilities_json: '{"webhooks":true,"polling":false,"rpcConfig":true}',
      });
    } finally {
      db.close();
    }
  });

  test('an upgrade keeps existing rows and marker times', () => {
    const db = new Database(':memory:');
    try {
      db.exec(fixture('v0.77.0.sql'));
      insertSession(db, 'kept', 'worker');
      migrate(db);
      expect(db.prepare("SELECT id, type FROM sessions WHERE id = 'kept'").get()).toEqual({
        id: 'kept',
        type: 'worker',
      });
      expect(
        db.prepare("SELECT applied_at FROM migration_markers WHERE key = 'migration_541'").get()
      ).toEqual({ applied_at: 1 });
    } finally {
      db.close();
    }
  });

  test('Space gets the v0.77.0 schema on fresh, upgraded and later-enabled databases', () => {
    compareWithRelease('v0.77.0-space.sql');
    const release = new Database(':memory:');
    const later = new Database(':memory:');
    try {
      release.exec(fixture('v0.77.0-space.sql'));
      runMigration608(release);
      later.exec(fixture('v0.77.0.sql'));
      migrate(later);
      expect(fullSchema(later)).toEqual(fullSchema(release));
    } finally {
      release.close();
      later.close();
    }
  });

  test('refuses Space tables whose migrations never finished, without changing them', () => {
    const db = new Database(':memory:');
    try {
      db.exec(fixture('v0.77.0-space.sql'));
      db.exec("DELETE FROM migration_markers WHERE key = 'space_migration_444'");
      const before = fullSchema(db);
      const markers = db.prepare('SELECT * FROM migration_markers ORDER BY key').all();
      expect(() => runMigrations(db, () => {})).toThrow('with v0.77.0 and "space" turned on');
      expect(fullSchema(db)).toEqual(before);
      expect(db.prepare('SELECT * FROM migration_markers ORDER BY key').all()).toEqual(markers);
    } finally {
      db.close();
    }
  });

  test('full schema comparison detects constraint, column, index and trigger differences', () => {
    const db = new Database(':memory:');
    try {
      migrate(db);
      db.exec(
        "CREATE TABLE parity_probe (id INTEGER PRIMARY KEY, value TEXT CHECK (value != 'forbidden'))"
      );
      let before = fullSchema(db);
      db.exec(
        "DROP TABLE parity_probe; CREATE TABLE parity_probe (id INTEGER PRIMARY KEY, value TEXT CHECK (value != 'different'))"
      );
      expect(fullSchema(db)).not.toEqual(before);
      before = fullSchema(db);
      db.exec(
        'ALTER TABLE parity_probe ADD COLUMN hidden TEXT GENERATED ALWAYS AS (value) VIRTUAL'
      );
      expect(fullSchema(db)).not.toEqual(before);
      before = fullSchema(db);
      db.exec('CREATE INDEX parity_probe_index ON parity_probe(value) WHERE value IS NOT NULL');
      expect(fullSchema(db)).not.toEqual(before);
      before = fullSchema(db);
      db.exec(
        "CREATE TRIGGER parity_probe_trigger AFTER INSERT ON parity_probe BEGIN UPDATE parity_probe SET value = 'changed' WHERE id = new.id; END"
      );
      expect(fullSchema(db)).not.toEqual(before);
      before = fullSchema(db);
      db.exec(
        "DROP TRIGGER parity_probe_trigger; CREATE TRIGGER parity_probe_trigger AFTER INSERT ON parity_probe BEGIN UPDATE parity_probe SET value = 'different' WHERE id = new.id; END"
      );
      expect(fullSchema(db)).not.toEqual(before);
    } finally {
      db.close();
    }
  });

  test('fresh space github creation keeps the base branch fresh column order', () => {
    const fresh = new Database(':memory:');
    const baseFresh = new Database(':memory:');
    try {
      for (const sql of BASE_V041_GITHUB_FRESH_DDL) baseFresh.exec(sql);
      createSpaceGitHubTables(fresh);
      const columns = (db: Database, table: string) =>
        (db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]).map(
          (row) => row.name
        );
      expect(columns(fresh, 'space_github_watched_repos')).toEqual(
        columns(baseFresh, 'space_github_watched_repos')
      );
      expect(columns(fresh, 'space_github_events')).toEqual(
        columns(baseFresh, 'space_github_events')
      );
    } finally {
      fresh.close();
      baseFresh.close();
    }
  });

  test('schema init promotes a stored zero polling intent for spaces with polling watches', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE spaces (id TEXT PRIMARY KEY)`);
      db.exec(`INSERT INTO spaces (id) VALUES ('space-a')`);
      createSpaceGitHubTables(db);
      db.prepare(
        `INSERT INTO space_github_watched_repos
           (id, space_id, owner, repo, enabled, webhook_enabled, polling_enabled, created_at, updated_at)
         VALUES ('w1', 'space-a', 'O', 'R', 1, 0, 1, 1, 1)`
      ).run();
      db.prepare(
        `INSERT INTO space_github_source_settings
           (space_id, enabled, polling_intent, created_at, updated_at)
         VALUES ('space-a', 1, 0, 5, 5)`
      ).run();
      createSpaceGitHubTables(db);
      expect(
        db
          .prepare(
            `SELECT polling_intent FROM space_github_source_settings WHERE space_id = 'space-a'`
          )
          .get()
      ).toEqual({ polling_intent: 1 });
    } finally {
      db.close();
    }
  });

  test('fresh session counters preserve the legacy task-agent exclusion through mutations', () => {
    const db = new Database(':memory:');
    try {
      migrate(db);
      insertSession(db, 'human', 'worker');
      insertSession(db, 'agent', 'space_task_agent');
      const counters = () =>
        db.prepare('SELECT total_count, archived_count FROM session_counters WHERE id = 1').get();
      expect(counters()).toEqual({ total_count: 1, archived_count: 0 });
      expect(
        db
          .prepare(`SELECT id FROM sessions WHERE ${humanSessionColumnsPredicate('')} ORDER BY id`)
          .all()
      ).toEqual([{ id: 'human' }]);
      db.exec("UPDATE sessions SET status = 'archived' WHERE id = 'agent'");
      expect(counters()).toEqual({ total_count: 1, archived_count: 0 });
      db.exec("UPDATE sessions SET type = 'worker' WHERE id = 'agent'");
      expect(counters()).toEqual({ total_count: 2, archived_count: 1 });
      db.exec("UPDATE sessions SET type = 'space_task_agent' WHERE id = 'agent'");
      expect(counters()).toEqual({ total_count: 1, archived_count: 0 });
      db.exec("DELETE FROM sessions WHERE id = 'agent'");
      expect(counters()).toEqual({ total_count: 1, archived_count: 0 });
    } finally {
      db.close();
    }
  });
});
