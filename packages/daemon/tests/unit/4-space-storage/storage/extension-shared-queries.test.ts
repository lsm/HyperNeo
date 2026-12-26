import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { SchemaExtension } from '../../../../src/storage/schema/extensions.ts';
import type { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository.ts';
import type { SessionRepository } from '../../../../src/storage/repositories/session-repository.ts';
import type { DaemonInventoryRepository } from '../../../../src/storage/repositories/daemon-inventory-repository.ts';
import type { Database } from '../../../../src/storage/sqlite-compat.ts';
import type { readWorkTurnPage } from '../../../../src/storage/work-turn-page.ts';
import { createTestSession } from '../../../helpers/database.ts';

const plugin = (id = 'plugin'): SchemaExtension => ({
  id,
  tables: () => {},
  messageTasks: {
    table: 'plugin_jobs',
    columns: ['id', 'space_id', 'task_number', 'status', 'completed_at', 'updated_at'],
  },
  inventory: [
    {
      kind: 'job',
      table: 'plugin_jobs',
      query: 'SELECT id, id AS name, status, updated_at AS updatedAt FROM plugin_jobs',
      visible: "status != 'archived'",
    },
  ],
  ownedSessions: { table: 'plugin_jobs', where: "s.id = 'worker'" },
  endedTaskSessions: { table: 'plugin_jobs', where: "s.id = 'worker'" },
  ownsWorkspace: (_db, spaceId, path) => spaceId === 'team' && path === '/team',
});

describe('extension parts of shared queries', () => {
  let db: Database;
  let register: (extension: SchemaExtension) => void;
  let messages: SDKMessageRepository;
  let sessions: SessionRepository;
  let inventory: DaemonInventoryRepository;
  let readPage: typeof readWorkTurnPage;

  beforeEach(async () => {
    vi.resetModules();
    const sqlite = await import('../../../../src/storage/sqlite-compat.ts');
    const schema = await import('../../../../src/storage/schema/index.ts');
    register = (await import('../../../../src/storage/schema/extensions.ts'))
      .registerSchemaExtension;
    const { SDKMessageRepository } = await import(
      '../../../../src/storage/repositories/sdk-message-repository.ts'
    );
    const { SessionRepository } = await import(
      '../../../../src/storage/repositories/session-repository.ts'
    );
    const { DaemonInventoryRepository } = await import(
      '../../../../src/storage/repositories/daemon-inventory-repository.ts'
    );
    readPage = (await import('../../../../src/storage/work-turn-page.ts')).readWorkTurnPage;
    db = new sqlite.Database(':memory:');
    schema.runMigrations(db, () => {});
    schema.createTables(db);
    for (const table of ['plugin_jobs', 'space_tasks'])
      db.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, space_id TEXT, task_number INTEGER,
        status TEXT, completed_at INTEGER, updated_at INTEGER, task_agent_session_id TEXT)`);
    db.exec(`CREATE TABLE spaces (id TEXT PRIMARY KEY, workspace_path TEXT);
      CREATE TABLE space_workspaces (space_id TEXT, path TEXT);
      INSERT INTO spaces VALUES ('team', '/elsewhere');
      INSERT INTO space_tasks VALUES ('job', 'team', 9, 'archived', NULL, 1, 'worker');
      INSERT INTO plugin_jobs VALUES ('job', 'team', 4, 'open', NULL, 1, NULL)`);
    sessions = new SessionRepository(db);
    sessions.createSession(createTestSession('worker'));
    db.exec(`INSERT INTO sdk_messages (id, session_id, task_id, message_type, sdk_message, timestamp, send_status)
      VALUES ('m1', 'worker', 'job', 'user', '{"type":"user","message":{"content":"otter report"}}',
        '2026-10-20T00:00:00.000Z', 'consumed')`);
    messages = new SDKMessageRepository(db);
    inventory = new DaemonInventoryRepository(db);
  });
  afterEach(() => db.close());

  const found = () =>
    messages.searchMessages({ query: 'otter' }).results.map((hit) => hit.taskNumber ?? null);
  const page = () => readPage(db, 'worker', undefined, 5, 0) as { turns: unknown[] };
  const reindex = () => {
    db.exec("INSERT OR IGNORE INTO message_search_pending VALUES ('m1', 1)");
    return messages.flushMessageSearchIndex();
  };

  test('without an extension, old Space rows change no answer', () => {
    expect(reindex()).toMatchObject({ failed: 0 });
    expect(found()).toEqual([null]);
    expect(messages.searchWorkChats('otter', 5)).toHaveLength(1);
    expect(page().turns).toHaveLength(1);
    expect(inventory.read({ limit: 5, includeArchived: true }).map(({ kind }) => kind)).toEqual([
      'session',
    ]);
    expect(inventory.readSession('worker')?.scopeOwned).toBe(0);
    expect(sessions.isWorkspaceRegisteredToSpace('team', '/other')).toBe(true);
    sessions.updateSession('worker', { status: 'archived' });
    expect(sessions.guardedUpdateSession('worker', { status: 'active' }, 'archived')).toBe(
      'written'
    );
  });

  test('search and turn reads follow the task table the extension registered', () => {
    register(plugin());
    expect(reindex()).toMatchObject({ failed: 0 });
    expect(found()).toEqual([4]);
    expect(page().turns).toHaveLength(1);
    sessions.updateSession('worker', { title: 'renamed' });
    db.exec("UPDATE plugin_jobs SET status = 'archived'");
    expect(found()).toEqual([]);
    expect(messages.searchWorkChats('otter', 5)).toEqual([]);
    expect(page().turns).toEqual([]);
  });

  test('the extension answers for inventory, session status and workspaces', () => {
    register(plugin());
    expect(
      inventory.read({ limit: 5, includeArchived: false }).map(({ kind, total }) => [kind, total])
    ).toEqual([
      ['session', 1],
      ['job', 1],
    ]);
    expect(inventory.readSession('worker')?.scopeOwned).toBe(1);
    sessions.updateSession('worker', { status: 'archived' });
    expect(sessions.guardedUpdateSession('worker', { status: 'active' }, 'archived')).toBe(
      'terminal-task'
    );
    const create = (id: string, ownershipPath: string) =>
      sessions.createSession(
        { ...createTestSession(id), context: { spaceId: 'team' } },
        { enforceWorkspaceOwnership: true, ownershipPath }
      );
    expect(() => create('refused', '/other')).toThrow(
      'Workspace /other is not registered to space team'
    );
    expect(sessions.getSession('refused')).toBeNull();
    create('allowed', '/team');
    expect(sessions.getSession('allowed')).not.toBeNull();
  });

  test('refuses a second extension with message tasks', () => {
    register(plugin());
    register(plugin());
    expect(() => register(plugin('other'))).toThrow(
      'Extension "plugin" already registered the message tasks'
    );
  });
});
