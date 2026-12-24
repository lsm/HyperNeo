import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { workerIdentity } from '@hyperneo/shared/types/worker-identity';
import { Database } from '../../../../src/storage/sqlite-compat';
import { createTables, runMigrations } from '../../../../src/storage/schema';
import { runMigration478 } from '../../../../src/storage/schema/m478-work-sessions';
import { runMigration479 } from '../../../../src/storage/schema/m479-work-session-activity';
import { runMigration554 } from '../../../../src/storage/schema/m554-work-session-change-seq';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository';
import { workSessionWrites } from '../../../../src/storage/repositories/work-session-repository';
import {
  startWorkSessionSync,
  syncClaudeOnChange,
  syncWorkSessions,
  workSessionRows,
} from '../../../../src/lib/drivers/work-session-sync';
import { EventLoopActivity } from '../../../../src/lib/event-loop-activity';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway';
import type { JobHandler } from '../../../../src/storage/job-queue-processor';
import type { Job } from '../../../../src/storage/repositories/job-queue-repository';
import type { WorkAdapter } from '../../../../src/lib/drivers/types';
import { claudeCodeSessions } from '../../../../src/lib/drivers/claude-code-adapter';

const adapter = (id: string, sessions?: WorkAdapter['sessions']) =>
  ({ id, capabilities: [], find: () => [], sessions }) as WorkAdapter;

describe('workSessionRows', () => {
  test('keeps every session under its adapter, named or not', () => {
    expect(
      workSessionRows('codex-desktop', [
        { id: 'a', name: 'Alpha', status: 'running', lastActivityAt: 7 },
        { id: 'b', name: '', status: 'done', lastActivityAt: 8 },
      ])
    ).toEqual([
      { adapter: 'codex-desktop', id: 'a', name: 'Alpha', status: 'running', lastActivityAt: 7 },
      { adapter: 'codex-desktop', id: 'b', name: '', status: 'done', lastActivityAt: 8 },
    ]);
  });
});

describe('claudeCodeSessions', () => {
  test('marks a session with no live process stopped, so refresh reads it once', () => {
    expect(
      claudeCodeSessions(
        [
          { sessionId: 'live', folder: '/a', at: 5 },
          { sessionId: 'gone', folder: '/b', at: 6 },
        ],
        [{ sessionId: 'live', status: 'busy', name: 'Worker' }]
      )
    ).toEqual([
      { id: 'live', name: 'Worker', status: 'running', lastActivityAt: 5 },
      { id: 'gone', name: '', status: 'stopped', lastActivityAt: 6 },
    ]);
  });
});

describe('syncWorkSessions', () => {
  test('scans each adapter once, skips one without sessions, survives a failed scan', async () => {
    let scans = 0;
    const saved: unknown[] = [];
    const changed = await syncWorkSessions(
      [
        adapter('one', async () => {
          scans += 1;
          return [{ id: 'a', name: 'Alpha', status: 'done', lastActivityAt: 1 }];
        }),
        adapter('none'),
        adapter('broken', async () => {
          throw new Error('scan failed');
        }),
      ],
      async (rows) => {
        saved.push(...rows);
        return rows.length;
      }
    );
    expect(scans).toBe(1);
    expect(changed).toBe(1);
    expect(saved).toEqual([
      { adapter: 'one', id: 'a', name: 'Alpha', status: 'done', lastActivityAt: 1 },
    ]);
  });
  test('saves a fast adapter before a slow scan returns, so its rows are never stale', async () => {
    const slow =
      Promise.withResolvers<
        { id: string; name: string; status: 'done'; lastActivityAt: number }[]
      >();
    const saved: string[] = [];
    const sync = syncWorkSessions(
      [
        adapter('hyperneo', async () => [
          { id: 'h', name: 'H', status: 'running', lastActivityAt: 1 },
        ]),
        adapter('slow', () => slow.promise),
      ],
      async (rows) => {
        saved.push(...rows.map((row) => row.adapter));
        return rows.length;
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(saved).toEqual(['hyperneo']);
    slow.resolve([{ id: 's', name: 'S', status: 'done', lastActivityAt: 1 }]);
    expect(await sync).toBe(2);
    expect(saved).toEqual(['hyperneo', 'slow']);
  });
});

describe('startWorkSessionSync', () => {
  test('syncs every adapter once at startup and leaves later runs to the todo sweep', async () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const handlers = new Map<string, JobHandler>();
    startWorkSessionSync(
      gatewayFor(db),
      { register: (queue, handler) => void handlers.set(queue, handler) },
      () => [
        adapter('one', async () => [{ id: 'a', name: 'A', status: 'done', lastActivityAt: 1 }]),
        adapter('two', async () => [{ id: 'b', name: 'B', status: 'done', lastActivityAt: 1 }]),
      ]
    );
    await sleep(20);
    const queued = () =>
      db.prepare("SELECT status FROM job_queue WHERE queue = 'work.sessions.sync'").all();
    expect(queued()).toHaveLength(1);
    db.exec('DELETE FROM job_queue');
    expect(await handlers.get('work.sessions.sync')!({} as Job)).toEqual({ changed: 2 });
    expect(queued()).toEqual([]);
    db.close();
  });

  test('runs one sync per adapter a second after a verb, and syncs only that adapter', async () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const handlers = new Map<string, JobHandler>();
    const scanned: string[] = [];
    const scan = (id: string) =>
      adapter(id, async () => {
        scanned.push(id);
        return [{ id: `${id}-1`, name: id, status: 'running', lastActivityAt: 1 }];
      });
    const before = Date.now();
    const syncNow = startWorkSessionSync(
      gatewayFor(db),
      { register: (queue, handler) => void handlers.set(queue, handler) },
      () => [scan('one'), scan('two')]
    );
    syncNow('one');
    syncNow('one');
    syncNow('two');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const jobs = db
      .prepare(
        "SELECT payload, run_at AS runAt FROM job_queue WHERE queue = 'work.sessions.sync.adapter' ORDER BY id"
      )
      .all() as { payload: string; runAt: number }[];
    expect(jobs.map((job) => JSON.parse(job.payload).adapter).sort()).toEqual(['one', 'two']);
    for (const job of jobs) expect(job.runAt).toBeGreaterThanOrEqual(before + 1_000);
    const run = handlers.get('work.sessions.sync.adapter')!;
    const activity = new EventLoopActivity();
    const deactivate = activity.activate();
    let phases: string[];
    try {
      expect(await run({ payload: { adapter: 'two' } } as unknown as Job)).toEqual({ changed: 1 });
      phases = activity
        .drain()
        .entries.filter(({ name }) => name === 'scanner:adapters')
        .map(({ kind }) => kind);
    } finally {
      deactivate();
    }
    expect(phases).toEqual(['start', 'end']);
    expect(scanned).toEqual(['two']);
    expect(db.prepare('SELECT adapter, id FROM work_sessions').all()).toEqual([
      { adapter: 'two', id: 'two-1' },
    ]);
    db.close();
  });
});

describe('saveSessions', () => {
  test('writes new and changed sessions, leaves unchanged rows alone', () => {
    const db = new Database(':memory:');
    runMigration478(db);
    runMigration479(db);
    runMigration554(db);
    const repository = new workSessionWrites.Repository(db);
    const row = { adapter: 'one', id: 'a', name: 'Alpha', status: 'done', lastActivityAt: 1 };
    expect(repository.saveSessions([row], 1)).toBe(1);
    expect(repository.saveSessions([row], 2)).toBe(0);
    expect(repository.saveSessions([{ ...row, name: 'Beta' }], 3)).toBe(1);
    expect(db.prepare('SELECT name, updated_at AS at FROM work_sessions').get()).toEqual({
      name: 'Beta',
      at: 3,
    });
    db.close();
  });

  test('gives each changed row its own number and leaves unchanged rows their number', () => {
    const db = new Database(':memory:');
    runMigration478(db);
    runMigration479(db);
    runMigration554(db);
    const repository = new workSessionWrites.Repository(db);
    const seq = () =>
      Object.fromEntries(
        (
          db.prepare('SELECT id, change_seq, archived FROM work_sessions ORDER BY id').all() as {
            id: string;
            change_seq: number;
            archived: number;
          }[]
        ).map((row) => [row.id, [row.change_seq, row.archived]])
      );
    const a = { adapter: 'one', id: 'a', name: 'A', status: 'running', lastActivityAt: 1 };
    const b = { adapter: 'one', id: 'b', name: 'B', status: 'running', lastActivityAt: 1 };
    const c = { adapter: 'two', id: 'c', name: 'C', status: 'done', lastActivityAt: 1 };
    expect(repository.saveSessions([a, b, c], 1)).toBe(3);
    expect(seq()).toEqual({ a: [1, 0], b: [2, 0], c: [3, 0] });
    expect(repository.saveSessions([a, b, c], 2)).toBe(0);
    expect(seq()).toEqual({ a: [1, 0], b: [2, 0], c: [3, 0] });
    expect(repository.saveSessions([a, { ...b, status: 'stopped', archived: true }, c], 3)).toBe(1);
    expect(seq()).toEqual({ a: [1, 0], b: [5, 1], c: [3, 0] });
    expect(
      repository.saveSessions(
        [
          { ...c, lastActivityAt: 2 },
          { ...a, name: 'A2' },
        ],
        4
      )
    ).toBe(2);
    expect(seq()).toEqual({ a: [7, 0], b: [5, 1], c: [6, 0] });
    db.close();
  });

  test('stops running rows of owned adapters written before startup, each with its own number', () => {
    const db = new Database(':memory:');
    runMigration478(db);
    runMigration479(db);
    runMigration554(db);
    const repository = new workSessionWrites.Repository(db);
    const row = (adapter: string, id: string, status: string) => ({
      adapter,
      id,
      name: id,
      status,
      lastActivityAt: 1,
    });
    repository.saveSessions(
      [
        row('cursor-cli', 'a', 'running'),
        row('cursor-cli', 'b', 'done'),
        row('antigravity-cli', 'c', 'running'),
        row('claude-code', 'd', 'running'),
      ],
      1
    );
    repository.saveSessions([row('cursor-cli', 'e', 'running')], 5);
    expect(repository.stopOrphans(['cursor-cli', 'antigravity-cli'], 5, 6)).toBe(2);
    expect(
      db.prepare('SELECT id, status, change_seq AS seq FROM work_sessions ORDER BY id').all()
    ).toEqual([
      { id: 'a', status: 'stopped', seq: 7 },
      { id: 'b', status: 'done', seq: 2 },
      { id: 'c', status: 'stopped', seq: 6 },
      { id: 'd', status: 'running', seq: 4 },
      { id: 'e', status: 'running', seq: 5 },
    ]);
    expect(repository.stopOrphans(['cursor-cli', 'antigravity-cli'], 5, 7)).toBe(0);
    db.close();
  });
});

describe('workerName', () => {
  function database() {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    db.exec('PRAGMA foreign_keys = OFF');
    return db;
  }

  test('prefers the synced name, then the latest todo title, else nothing', () => {
    const db = database();
    const repository = new NeoTodoSessionRepository(db);
    const ref = { adapter: 'claude-code', id: 'a' };
    const session = db.prepare(
      'INSERT INTO neo_todo_sessions (todo_id, target, ref) VALUES (?, ?, ?)'
    );
    const todo = db.prepare(
      `INSERT INTO neo_todos (id, matter_id, position, title, done_when, created_at, updated_at)
       VALUES (?, 'ask', 0, ?, 'Seen', 0, ?)`
    );
    for (const [id, title, at] of [
      ['t1', 'Older todo', 1],
      ['t2', 'Newer todo', 2],
    ] as const) {
      todo.run(id, title, at);
      session.run(id, '{}', JSON.stringify(ref));
    }
    expect(repository.workerName({ adapter: 'claude-code', id: 'none' })).toBeNull();
    expect(repository.workerName(ref)).toBe('Newer todo');
    expect(repository.workerName(workerIdentity(ref, null))).toBe('Newer todo');
    todo.run('t3', 'Remote todo', 3);
    session.run('t3', '{}', '{"adapter":"codex-desktop","daemon":"other","id":"b"}');
    expect(repository.workerName({ adapter: 'codex-desktop', id: 'b', daemon: 'other' })).toBe(
      'Remote todo'
    );
    todo.run('t4', 'Queued todo', 4);
    db.prepare('INSERT INTO neo_todo_sessions (todo_id, target) VALUES (?, ?)').run(
      't4',
      JSON.stringify({ ref: { adapter: 'claude-code', id: 'queued' } })
    );
    expect(repository.workerName({ adapter: 'claude-code', id: 'queued' })).toBe('Queued todo');
    new workSessionWrites.Repository(db).saveSessions(
      [{ ...ref, name: 'Synced', status: 'done', lastActivityAt: 1 }],
      1
    );
    expect(repository.workerName(ref)).toBe('Synced');
    new workSessionWrites.Repository(db).saveSessions(
      [{ ...ref, name: '', status: 'done', lastActivityAt: 2 }],
      2
    );
    expect(repository.workerName(ref)).toBe('Newer todo');
    expect(repository.workerName({ ...ref, daemon: 'other' })).toBeNull();
    db.close();
  });
});

describe('syncClaudeOnChange', () => {
  test('a registration change or a Desktop exchange syncs both Claude adapters until closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-registrations-'));
    const synced: string[] = [];
    let exchange = () => {};
    const claude = syncClaudeOnChange((adapter) => synced.push(adapter), dir, {
      subscribe: (listener) => {
        exchange = listener;
        return () => {
          exchange = () => {};
        };
      },
    });
    writeFileSync(join(dir, '123.json'), '{}');
    for (let i = 0; i < 50 && !synced.length; i++) await sleep(20);
    expect(new Set(synced)).toEqual(new Set(['claude-code', 'claude-desktop']));
    synced.length = 0;
    exchange();
    expect(synced).toEqual(['claude-code', 'claude-desktop']);
    await claude.close?.();
    synced.length = 0;
    exchange();
    writeFileSync(join(dir, '456.json'), '{}');
    await sleep(200);
    expect(synced).toEqual([]);
  });

  test('a registrations folder created after start is watched from the next check', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'claude-home-')), 'sessions');
    const synced: string[] = [];
    let exchange = () => {};
    const claude = syncClaudeOnChange((adapter) => synced.push(adapter), dir, {
      subscribe: (listener) => {
        exchange = listener;
        return () => {};
      },
    });
    exchange();
    expect(synced).toEqual(['claude-code', 'claude-desktop']);
    synced.length = 0;
    mkdirSync(dir);
    claude.check();
    claude.check();
    writeFileSync(join(dir, '789.json'), '{}');
    for (let i = 0; i < 50 && !synced.length; i++) await sleep(20);
    await claude.close?.();
    expect(new Set(synced)).toEqual(new Set(['claude-code', 'claude-desktop']));
  });
});
