import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, test, vi } from 'vitest';

// Every release with marker 238 ran 13–227, then 238, then 228–237. An upgrade
// that stopped right after 238 passes the start check with 228–237 still waiting,
// and the Space ones among them must still convert stored data once Space is on.
const V041_SQL = readFileSync(
  new URL('./fixtures/schema-baseline/v0.41.0.sql', import.meta.url),
  'utf8'
);

async function openInterruptedUpgrade() {
  vi.resetModules();
  const { createTables, runMigrations } = await import(
    '../../../../../src/storage/schema/index.ts'
  );
  const { assertSupportedDatabaseVersion } = await import(
    '../../../../../src/storage/schema/upgrade-floor.ts'
  );
  const { Database } = await import('../../../../../src/storage/sqlite-compat.ts');
  const { registerSchemaExtension } = await import(
    '../../../../../src/storage/schema/extensions.ts'
  );
  const { SPACE_SCHEMA } = await import(
    '../../../../../../space/src/storage/schema/space-schema.ts'
  );

  const db = new Database(':memory:');
  db.exec(V041_SQL);
  db.exec("DELETE FROM migration_markers WHERE key BETWEEN 'migration_228' AND 'migration_237'");
  db.exec(
    `INSERT INTO spaces (id, slug, workspace_path, name, created_at, updated_at)
     VALUES ('space-1', 'space-1', '/tmp/space-1', 'Space', 1, 1)`
  );
  db.exec(
    `INSERT INTO space_long_horizon_agents
       (id, space_id, handle, display_name, instructions, created_at, updated_at)
     VALUES ('agent-old', 'space-1', 'reviewer', 'Reviewer', 'Review the change.', 1, 1)`
  );
  db.exec(
    `INSERT INTO space_workflows (id, space_id, name, created_at, updated_at)
     VALUES ('wf-1', 'space-1', 'Review', 1, 1)`
  );
  db.prepare(
    `INSERT INTO space_workflow_nodes (id, workflow_id, name, config, created_at, updated_at)
     VALUES ('node-1', 'wf-1', 'review', ?, 1, 1)`
  ).run(JSON.stringify({ agents: [{ agentId: 'agent-old', name: 'reviewer' }] }));

  return {
    open: () => {
      assertSupportedDatabaseVersion(db);
      runMigrations(db, () => {});
      createTables(db);
    },
    turnSpaceOn: () => registerSchemaExtension(SPACE_SCHEMA),
    marked: (key: string) => !!db.prepare('SELECT 1 FROM migration_markers WHERE key = ?').get(key),
    step: () =>
      JSON.parse(
        (
          db.prepare("SELECT config FROM space_workflow_nodes WHERE id = 'node-1'").get() as {
            config: string;
          }
        ).config
      ) as { agents: Array<Record<string, unknown>> },
    template: (key: string) =>
      db
        .prepare(
          'SELECT key, handle, display_name, instructions FROM space_agent_templates WHERE key = ?'
        )
        .get(key) as Record<string, unknown> | null,
  };
}

// 228 adds the template; 231, which waits with it, then clears the old link.
const CONVERTED_SLOT = {
  agentId: '',
  name: 'reviewer',
  templateKey: 'migrated.agent.agent-old',
};
const TEMPLATE = {
  key: 'migrated.agent.agent-old',
  handle: 'reviewer',
  display_name: 'Reviewer',
  instructions: 'Review the change.',
};

describe('an upgrade that stopped right after migration 238', () => {
  beforeEach(() => vi.resetModules());

  test('with Space on, migration 228 gives the waiting workflow step its template', async () => {
    const db = await openInterruptedUpgrade();
    db.turnSpaceOn();
    db.open();

    expect(db.marked('migration_228')).toBe(true);
    expect(db.step().agents).toEqual([CONVERTED_SLOT]);
    expect(db.template(TEMPLATE.key)).toEqual(TEMPLATE);
  });

  test('with Space off, migration 228 waits; once Space is on it converts the step', async () => {
    const db = await openInterruptedUpgrade();
    db.open();

    expect(db.marked('migration_228')).toBe(false);
    expect(db.step().agents).toEqual([{ agentId: 'agent-old', name: 'reviewer' }]);
    expect(db.template(TEMPLATE.key)).toBeNull();

    db.turnSpaceOn();
    db.open();

    expect(db.marked('migration_228')).toBe(true);
    expect(db.step().agents).toEqual([CONVERTED_SLOT]);
    expect(db.template(TEMPLATE.key)).toEqual(TEMPLATE);
  });
});
