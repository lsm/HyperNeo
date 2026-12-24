import {
  hyperneoAdapterReads,
  readHyperneoSession,
} from '../../../../src/storage/repositories/hyperneo-adapter-reads.ts';
import { EventEmitter } from 'node:events';
import { describe, expect, test } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat';
import { createTables, runMigrations } from '../../../../src/storage/schema';
import { SessionRepository } from '../../../../src/storage/repositories/session-repository';
import {
  readWorkSession,
  workSessionWrites,
} from '../../../../src/storage/repositories/work-session-repository';
import type { WorkSessionFact } from '../../../../src/lib/drivers/types';
import {
  createHyperneoAdapter,
  hyperneoSessionFact,
  type HyperneoAdapterDeps,
} from '../../../../src/lib/drivers/hyperneo-adapter';
import { recordHyperneoSessionChanges } from '../../../../src/lib/drivers/work-session-sync';

function database() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const insert = db.prepare(
    `INSERT INTO sessions (id, title, workspace_path, status, created_at, last_active_at,
       processing_state, type, config, metadata)
     VALUES (?, ?, '/focus/repo', ?, '2026-11-30T12:00:00.000Z', '2026-11-30T12:00:00.000Z',
       ?, 'worker', '{}', '{}')`
  );
  insert.run('live', 'Live worker', 'active', '{"status":"processing"}');
  insert.run('gone', 'Archived worker', 'archived', null);
  insert.run('neo:main', 'Neo', 'active', null);
  return db;
}

const at = Date.parse('2026-11-30T12:00:00.000Z');

describe('HyperNeo work sessions', () => {
  test('sessions() lists own sessions with their work status, archived ones stopped', async () => {
    const db = database();
    const adapter = createHyperneoAdapter({
      db: () => db,
      sessions: {},
    } as unknown as HyperneoAdapterDeps);
    const sessions = await adapter.sessions?.();
    expect(sessions?.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
      {
        id: 'gone',
        name: 'Archived worker',
        status: 'stopped',
        archived: true,
        lastActivityAt: at,
      },
      { id: 'live', name: 'Live worker', status: 'running', lastActivityAt: at },
    ]);
    db.close();
  });

  function find(db: Database, includeClosed: boolean, prepare = (sql: string) => db.prepare(sql)) {
    return hyperneoAdapterReads.run(
      { prepare } as never,
      { method: 'find', args: [includeClosed] },
      undefined as never
    ) as { sessions: { id: string }[] };
  }

  test('find lists open sessions before closed ones when their last activity ties', () => {
    const db = database();
    db.exec(`INSERT INTO sessions
        (id, title, workspace_path, status, created_at, last_active_at, type, config, metadata)
      SELECT 'a-closed', title, workspace_path, 'ended', created_at, last_active_at, type, config,
        metadata FROM sessions WHERE id = 'gone';
      INSERT INTO sessions
        (id, title, workspace_path, status, created_at, last_active_at, type, config, metadata)
      SELECT 'a-live', title, workspace_path, status, created_at, last_active_at, type, config,
        metadata FROM sessions WHERE id = 'live'`);
    const ids = (includeClosed: boolean) => find(db, includeClosed).sessions.map(({ id }) => id);
    expect(ids(true)).toEqual(['live', 'a-live', 'gone', 'a-closed']);
    expect(ids(false)).toEqual(['live', 'a-live']);
    db.close();
  });

  test('find picks folders and sessions from the folder index', () => {
    const db = database();
    const statements: string[] = [];
    find(db, true, (sql) => (statements.push(sql), db.prepare(sql)));
    const searches = statements
      .filter((sql) => sql.includes('FROM sessions'))
      .flatMap((sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
      .map(({ detail }) => detail)
      .filter((detail) => /^(SCAN|SEARCH) sessions\b/.test(detail))
      .map((detail) => detail.match(/INDEX (\w+)|PRIMARY KEY/)?.[1] ?? detail);
    expect(searches).toEqual([
      'idx_sessions_folder_activity',
      'idx_sessions_folder_activity',
      'idx_sessions_folder_activity',
      'SEARCH sessions USING INTEGER PRIMARY KEY (rowid=?)',
    ]);
    db.close();
  });

  function listen(db: Database) {
    const emitter = new EventEmitter();
    const sessionRepo = new SessionRepository(db, {
      notifyChange: (table, scope) => emitter.emit(`change:${table}`, { table, version: 1, scope }),
    });
    const workSessions = new workSessionWrites.Repository(db);
    const saves: number[] = [];
    recordHyperneoSessionChanges(
      emitter,
      (sessionId) => {
        const row = readHyperneoSession(db, sessionId);
        return row ? hyperneoSessionFact(row) : null;
      },
      (sessionId) => readWorkSession(db, 'hyperneo', sessionId) as WorkSessionFact | null,
      (session) => {
        saves.push(workSessions.saveSessions([{ adapter: 'hyperneo', ...session }], 1));
      }
    );
    return { sessionRepo, saves };
  }

  const rows = (db: Database) =>
    db
      .prepare(
        "SELECT id, status, archived FROM work_sessions WHERE adapter = 'hyperneo' ORDER BY id"
      )
      .all();

  test('a session state write updates its row at once and skips writes that change nothing', () => {
    const db = database();
    const { sessionRepo, saves } = listen(db);

    sessionRepo.updateSession('live', { processingState: '{"status":"waiting_for_input"}' });
    expect(rows(db)).toEqual([{ id: 'live', status: 'needs_you', archived: 0 }]);

    sessionRepo.updateSession('live', { title: 'Live worker' });
    sessionRepo.updateSession('live', { status: 'archived' });
    expect(rows(db)).toEqual([{ id: 'live', status: 'stopped', archived: 1 }]);

    sessionRepo.updateSession('neo:main', { processingState: '{"status":"processing"}' });
    expect(rows(db)).toEqual([{ id: 'live', status: 'stopped', archived: 1 }]);
    expect(saves).toEqual([1, 1]);
    db.close();
  });

  test('deleting a session stops its row instead of leaving it running', () => {
    const db = database();
    const { sessionRepo } = listen(db);

    sessionRepo.updateSession('live', { processingState: '{"status":"processing"}' });
    expect(rows(db)).toEqual([{ id: 'live', status: 'running', archived: 0 }]);

    sessionRepo.deleteSession('live');
    expect(rows(db)).toEqual([{ id: 'live', status: 'stopped', archived: 1 }]);
    db.close();
  });
});
