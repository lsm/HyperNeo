import { EventEmitter } from 'node:events';
import { describe, expect, test } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat';
import { createTables, runMigrations } from '../../../../src/storage/schema';
import { SessionRepository } from '../../../../src/storage/repositories/session-repository';
import { workSessionWrites } from '../../../../src/storage/repositories/work-session-repository';
import {
  createHyperneoAdapter,
  hyperneoSessionFact,
  readHyperneoSession,
  type HyperneoAdapterDeps,
} from '../../../../src/lib/drivers/hyperneo-adapter';
import { recordHyperneoSessionChanges } from '../../../../src/lib/drivers/work-session-sync';

function database() {
  const db = new Database(':memory:');
  createTables(db);
  runMigrations(db, () => {});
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

  test('a session state write updates its work_sessions row at once', () => {
    const db = database();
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
      (session) => {
        saves.push(workSessions.saveSessions([{ adapter: 'hyperneo', ...session }], 1));
      }
    );
    const row = () =>
      db
        .prepare(
          "SELECT id, status, archived FROM work_sessions WHERE adapter = 'hyperneo' ORDER BY id"
        )
        .all();

    sessionRepo.updateSession('live', { processingState: '{"status":"waiting_for_input"}' });
    expect(row()).toEqual([{ id: 'live', status: 'needs_you', archived: 0 }]);

    sessionRepo.updateSession('live', { status: 'archived' });
    expect(row()).toEqual([{ id: 'live', status: 'stopped', archived: 1 }]);

    sessionRepo.updateSession('neo:main', { processingState: '{"status":"processing"}' });
    expect(row()).toEqual([{ id: 'live', status: 'stopped', archived: 1 }]);
    expect(saves).toEqual([1, 1]);
    db.close();
  });
});
