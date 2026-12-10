import type { Session, SessionStatus } from '@hyperneo/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createNightlyChild } from '../../../../src/lib/neo/nightly-child.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import type { Database } from '../../../../src/storage/database.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database as Sqlite } from '../../../../src/storage/sqlite-compat.ts';

const root = 'neo:main';
const attempt = {
  parentId: root,
  runId: 'run',
  model: 'sonnet',
  provider: 'anthropic',
  brief: 'Review the evidence.',
};

describe('createNightlyChild', () => {
  let sqlite: Sqlite;
  let rows: Map<string, Session>;
  let failures: unknown[];
  let deps: Parameters<typeof createNightlyChild>;
  const add = (id: string, status: SessionStatus) =>
    rows.set(id, {
      id,
      status,
      title: id,
      workspacePath: '/neo',
      config: { model: 'sonnet', provider: 'anthropic' },
    } as unknown as Session);
  const status = (id: string) => rows.get(id)?.status;
  const update = async (id: string, change: Partial<Session>) => {
    rows.set(id, { ...rows.get(id)!, ...change });
  };

  beforeEach(() => {
    sqlite = new Sqlite(':memory:');
    createTables(sqlite);
    runMigrations(sqlite, () => {});
    sqlite
      .prepare(
        `INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata)
         VALUES (?, 'Neo', 'general', '/neo', '', '', 'active', '{}', '{}')`
      )
      .run(root);
    sqlite
      .prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')")
      .run(root);
    rows = new Map();
    failures = [];
    add(root, 'active');
    const sessions = {
      listSessions: () => [...rows.values()].filter((row) => row.status !== 'archived'),
      getSessionFromDB: (id: string) => rows.get(id) ?? null,
      createSession: async (params: { sessionId: string }) => add(params.sessionId, 'active'),
      grantNightlyOperationMcp: async () => ({ revoke: async () => {} }),
      updateSession: update,
      interruptInMemorySession: async () => {},
      archiveSessionResources: (id: string) => update(id, { status: 'archived' }),
    } as unknown as SessionManager;
    const db = {
      getDatabase: () => sqlite,
      getSession: (id: string) => rows.get(id) ?? null,
      getJobQueueRepo: () => new JobQueueRepository(sqlite),
    } as unknown as Database;
    deps = [db, sessions, (error) => failures.push(error)];
  });

  afterEach(() => {
    sqlite.close();
  });

  test('starts the review at the thinking level it was chosen with', async () => {
    const createSession = vi.spyOn(deps[1], 'createSession');
    await createNightlyChild(...deps).start({ ...attempt, thinkingLevel: 'max' });
    expect(createSession.mock.calls.map(([params]) => params.config?.thinkingLevel)).toEqual([
      'max',
    ]);
  });

  test.each(['idle', 'interrupted'])(
    'archives the review once its turn ends %s, not before',
    async (end) => {
      const nightly = createNightlyChild(...deps);
      const id = await nightly.start(attempt);
      await nightly.observe(id, 'idle');
      await nightly.observe(id, 'processing');
      expect(status(id)).toBe('active');
      await nightly.observe(id, end);
      await vi.waitFor(() => expect(status(id)).toBe('archived'));
      expect(status(root)).toBe('active');
      expect(failures).toEqual([]);
    }
  );

  test('startup archives leftover reviews and nothing else', async () => {
    const kept: Record<string, SessionStatus> = {
      'neo:clone:other': 'ended',
      'neo:project': 'ended',
      'ended-goal': 'ended',
      'worker-neo:clone:named': 'ended',
      worker: 'active',
    };
    for (const [id, state] of Object.entries(kept)) add(id, state);
    add('neo:nightly:left', 'ended');
    add('neo:nightly:orphan', 'active');

    await createNightlyChild(...deps).recover();

    for (const id of ['neo:nightly:left', 'neo:nightly:orphan'])
      await vi.waitFor(() => expect(status(id)).toBe('archived'));
    expect(Object.fromEntries(Object.keys(kept).map((id) => [id, status(id)]))).toEqual(kept);
    expect(status(root)).toBe('active');
    expect(failures).toEqual([]);
  });
});
