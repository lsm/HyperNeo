import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { SessionToolSelection } from '@hyperneo/shared/types/session-tool-choice';
import { createTestSession } from '../../../helpers/database.ts';
import type { SchemaExtension } from '../../../../src/storage/schema/extensions.ts';
import type { Database } from '../../../../src/storage/sqlite-compat.ts';
import type { ToolDefaultTransition } from '../../../../src/storage/repositories/tool-default-transition.ts';

const selection = (selected: boolean): SessionToolSelection => ({
  version: 1,
  choices: { 'mcp:browser': { selected, aliases: ['browser'] } },
});
const enable: ToolDefaultTransition = {
  mutations: [{ repository: 'registry', method: 'update', args: ['browser', { enabled: true }] }],
  edits: [{ key: 'mcp:browser', selected: true }],
};
const plugin = (id = 'plugin'): SchemaExtension => ({
  id,
  tables: () => {},
  toolDefaults: {
    table: 'plugin_teams',
    idColumn: 'id',
    column: 'options',
    updatedAtColumn: 'updated_at',
    updatedAt: () => 7,
  },
});

describe('extension tool defaults', () => {
  let db: Database;
  let register: (extension: SchemaExtension) => void;
  let changed: string[];
  let transition: (request: ToolDefaultTransition) => { ok: boolean; reason?: string };
  let migrate: () => number;
  let initial: (spaceId?: string) => SessionToolSelection;

  const stored = (table: string, column: string) =>
    JSON.parse(
      (db.prepare(`SELECT ${column} AS value FROM ${table}`).get() as { value: string }).value
    );

  beforeEach(async () => {
    vi.resetModules();
    const sqlite = await import('../../../../src/storage/sqlite-compat.ts');
    const schema = await import('../../../../src/storage/schema/index.ts');
    const extensions = await import('../../../../src/storage/schema/extensions.ts');
    const { ChangeRecorder } = await import('../../../../src/storage/db-gateway/db-op.ts');
    const { toolDefaultTransitions } = await import(
      '../../../../src/storage/repositories/tool-default-transition.ts'
    );
    const { migrateSessionToolSelections } = await import(
      '../../../../src/storage/repositories/session-tool-selection-migration.ts'
    );
    const { initialSessionToolSelection } = await import(
      '../../../../src/storage/repositories/session-initial-tool-selection.ts'
    );
    register = extensions.registerSchemaExtension;
    db = new sqlite.Database(':memory:');
    schema.runMigrations(db, () => {});
    schema.createTables(db);
    db.exec(`CREATE TABLE plugin_teams (id TEXT PRIMARY KEY, options TEXT, updated_at INTEGER);
      CREATE TABLE spaces (id TEXT PRIMARY KEY, config TEXT, updated_at INTEGER);
      INSERT INTO app_mcp_servers (id,name,source_type,command,enabled)
        VALUES ('browser','browser','stdio','synthetic',0);`);
    for (const [table, column] of [
      ['plugin_teams', 'options'],
      ['spaces', 'config'],
    ]) {
      db.prepare(`INSERT INTO ${table} (id,${column},updated_at) VALUES ('team',?,1)`).run(
        JSON.stringify({ keep: table, toolSelectionDefaults: selection(false) })
      );
    }
    db.prepare('UPDATE global_settings SET settings=? WHERE id=1').run(
      JSON.stringify({ toolSelectionDefaults: selection(false) })
    );
    changed = [];
    transition = (request) => {
      const changes = new ChangeRecorder();
      const result = toolDefaultTransitions.run(db, { method: 'apply', args: [request] }, changes);
      changed = changes.changes.map((change) => change.table);
      return result as { ok: boolean; reason?: string };
    };
    migrate = () => migrateSessionToolSelections(db, { skills: [], registry: [], overrides: [] });
    initial = (spaceId) =>
      initialSessionToolSelection(db, {
        ...createTestSession('new'),
        context: spaceId ? { spaceId } : undefined,
      });
  });
  afterEach(() => db.close());

  test('a global change reaches the table the extension registered and no other', () => {
    register(plugin());
    expect(transition(enable).ok).toBe(true);
    expect(stored('plugin_teams', 'options')).toEqual({
      keep: 'plugin_teams',
      toolSelectionDefaults: selection(true),
    });
    expect(db.prepare('SELECT updated_at FROM plugin_teams').get()).toEqual({ updated_at: 7 });
    expect(stored('spaces', 'config').toolSelectionDefaults).toEqual(selection(false));
    expect(changed).toContain('plugin_teams');
  });

  test('without an extension only the global defaults change, even beside old Space rows', () => {
    expect(transition(enable).ok).toBe(true);
    expect(stored('global_settings', 'settings').toolSelectionDefaults).toEqual(selection(true));
    expect(stored('spaces', 'config').toolSelectionDefaults).toEqual(selection(false));
    expect(transition({ extensionScopeId: 'team', mutations: [], edits: [] })).toEqual({
      ok: false,
      reason: 'default_target_not_found',
    });
  });

  test('a new session takes its scope defaults from the extension, else the global ones', () => {
    db.prepare('UPDATE global_settings SET settings=? WHERE id=1').run(
      JSON.stringify({ toolSelectionDefaults: selection(true) })
    );
    expect(initial('team').choices['mcp:browser']?.selected).toBe(true);
    register(plugin());
    expect(initial('team').choices['mcp:browser']?.selected).toBe(false);
    expect(initial().choices['mcp:browser']?.selected).toBe(true);
  });

  test('startup fills missing defaults only in the registered table', () => {
    db.exec("UPDATE plugin_teams SET options='{}'; UPDATE spaces SET config='{}'");
    expect(migrate()).toBe(0);
    register(plugin());
    expect(migrate()).toBe(1);
    expect(stored('plugin_teams', 'options').toolSelectionDefaults).toBeDefined();
    expect(stored('spaces', 'config')).toEqual({});
  });

  test('refuses a second extension with tool defaults', () => {
    register(plugin());
    register(plugin());
    expect(() => register(plugin('other'))).toThrow(
      'Extension "plugin" already registered the tool defaults'
    );
  });
});
