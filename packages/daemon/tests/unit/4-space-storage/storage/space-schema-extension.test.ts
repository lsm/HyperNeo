import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const SPACE_TABLES = [
  'spaces',
  'space_tasks',
  'space_goals',
  'space_workflows',
  'node_executions',
  'evolution_scopes',
  'direct_task_execution_attempts',
  'space_agent_memory',
  'space_agent_template_hides',
  'space_session_event_subscriptions',
  'task_message_rows',
];

async function freshSchema(path = ':memory:') {
  vi.resetModules();
  const { createTables, runMigrations } = await import('../../../../src/storage/schema/index.ts');
  const { Database } = await import('../../../../src/storage/sqlite-compat.ts');
  const { registerSchemaExtension } = await import('../../../../src/storage/schema/extensions.ts');
  const { SPACE_SCHEMA } = await import('../../../../../space/src/storage/schema/space-schema.ts');
  const db = new Database(path);
  return {
    db,
    migrate: () => {
      runMigrations(db, () => {});
      createTables(db);
    },
    turnSpaceOn: () => registerSchemaExtension(SPACE_SCHEMA),
    tables: () =>
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((row) => row.name),
    marker: (key: string) => !!db.prepare('SELECT 1 FROM migration_markers WHERE key = ?').get(key),
    schema: () =>
      db
        .prepare(
          'SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name'
        )
        .all(),
  };
}

describe('Space schema extension', () => {
  beforeEach(() => vi.resetModules());

  test('a fresh install with Space off creates no Space tables and writes no Space markers', async () => {
    const off = await freshSchema();
    off.migrate();
    expect(off.tables()).toContain('sessions');
    expect(off.tables().filter((table) => SPACE_TABLES.includes(table))).toEqual([]);
    for (const key of ['space_migration_420', 'space_migration_444', 'space_migration_566'])
      expect(off.marker(key)).toBe(false);
    expect(off.marker('schema_baseline_space')).toBe(false);
    expect(off.marker('migration_420')).toBe(true);
  });

  test('turning Space on later gives the same schema as a fresh install with Space on', async () => {
    const on = await freshSchema();
    on.turnSpaceOn();
    on.migrate();
    const expected = on.schema();

    const later = await freshSchema();
    later.migrate();
    later.turnSpaceOn();
    later.migrate();
    expect(later.schema()).toEqual(expected);
    expect(later.marker('space_migration_566')).toBe(true);
    expect(later.marker('schema_baseline_space')).toBe(true);
  });

  test('a database that already has Space keeps its tables and only records the baseline', async () => {
    const existing = await freshSchema();
    existing.turnSpaceOn();
    existing.migrate();
    existing.db.exec("DELETE FROM migration_markers WHERE key = 'schema_baseline_space'");
    existing.db.exec(
      `INSERT INTO spaces (id, slug, workspace_path, name, created_at, updated_at)
       VALUES ('kept', 'kept', '/tmp/kept', 'Kept', 1, 1)`
    );
    const before = existing.schema();
    existing.migrate();
    expect(existing.schema()).toEqual(before);
    expect(existing.marker('schema_baseline_space')).toBe(true);
    expect(existing.db.prepare("SELECT id FROM spaces WHERE id = 'kept'").get()).toEqual({
      id: 'kept',
    });
  });

  test('task message rows keep following messages while Space is off and after it returns', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'space-off-')), 'daemon.db');
    const rows = (db: Awaited<ReturnType<typeof freshSchema>>) =>
      db.db.prepare('SELECT id, turn_index FROM task_message_rows ORDER BY id').all();
    const write = (db: Awaited<ReturnType<typeof freshSchema>>, id: string) =>
      db.db
        .prepare(
          `INSERT INTO sdk_messages (id, session_id, task_id, message_type, sdk_message, timestamp, conversation_turn_index)
           VALUES (?, 's', 't', 'assistant', '{}', '2026-10-20T00:00:00Z', 1)`
        )
        .run(id);
    try {
      const on = await freshSchema(file);
      on.turnSpaceOn();
      on.migrate();
      on.db.exec(
        `INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata)
         VALUES ('s', '', '', '', 'active', '{}', '{}')`
      );
      write(on, 'a');
      write(on, 'b');
      const schema = on.schema();
      on.db.close();

      const off = await freshSchema(file);
      off.migrate();
      expect(off.schema()).toEqual(schema);
      write(off, 'c');
      off.db.exec("DELETE FROM sdk_messages WHERE id = 'a'");
      off.db.exec("UPDATE sdk_messages SET conversation_turn_index = 7 WHERE id = 'b'");
      const whileOff = [
        { id: 'b', turn_index: 7 },
        { id: 'c', turn_index: 1 },
      ];
      expect(rows(off)).toEqual(whileOff);
      off.db.close();

      const back = await freshSchema(file);
      back.turnSpaceOn();
      back.migrate();
      expect(back.schema()).toEqual(schema);
      write(back, 'd');
      expect(rows(back)).toEqual([...whileOff, { id: 'd', turn_index: 1 }]);
      back.db.close();
    } finally {
      rmSync(dirname(file), { recursive: true, force: true });
    }
  });

  test('the workflow artifact repair waits for Space and then runs at every start', async () => {
    const db = await freshSchema();
    db.db.exec(
      readFileSync(
        new URL('./migrations/fixtures/schema-baseline/v0.77.0-space.sql', import.meta.url),
        'utf8'
      )
    );
    db.db.exec(`
      INSERT INTO spaces (id, slug, workspace_path, name, created_at, updated_at)
        VALUES ('space-1', 'space-1', '/tmp/space-1', 'Space', 1, 1);
      INSERT INTO space_workflows (id, space_id, name, created_at, updated_at)
        VALUES ('wf-1', 'space-1', 'Flow', 1, 1);
      INSERT INTO space_workflow_runs (id, space_id, workflow_id, title, created_at, updated_at)
        VALUES ('run-1', 'space-1', 'wf-1', 'Run', 1, 1);
    `);
    const insertLegacy = (id: string) =>
      db.db
        .prepare(
          `INSERT INTO workflow_run_artifacts (id, run_id, node_id, artifact_type, artifact_key, data, created_at, updated_at)
           VALUES (?, 'run-1', ?, 'pr', '', '{"url":"https://example.com/pr/1"}', 1, 1)`
        )
        .run(id, id);
    const artifactType = (id: string) =>
      (
        db.db.prepare('SELECT artifact_type FROM workflow_run_artifacts WHERE id = ?').get(id) as {
          artifact_type: string;
        }
      ).artifact_type;

    insertLegacy('before-space');
    db.migrate();
    expect(artifactType('before-space')).toBe('pr');

    db.turnSpaceOn();
    db.migrate();
    expect(artifactType('before-space')).toBe('link');

    insertLegacy('after-space');
    db.migrate();
    expect(artifactType('after-space')).toBe('link');
  });
});
