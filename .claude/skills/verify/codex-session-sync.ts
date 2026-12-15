import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { Database as SQLite } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { Database } from '../../../packages/daemon/src/storage/index.ts';
import { createReactiveDatabase } from '../../../packages/daemon/src/storage/reactive-database.ts';
import {
  type WorkSessionRow,
  workSessionWrites,
} from '../../../packages/daemon/src/storage/repositories/work-session-repository.ts';
import {
  type CodexDesktopAdapterDeps,
  createCodexDesktopAdapter,
} from '../../../packages/daemon/src/lib/drivers/codex-desktop-adapter.ts';
import { syncWorkSessions } from '../../../packages/daemon/src/lib/drivers/work-session-sync.ts';
const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const statePath = join(run, 'synthetic.sqlite');
const source = new SQLite(statePath);
const total = 350000;
const open: string[] = [];
const closed: string[] = [];
try {
  source.exec(`CREATE TABLE projects(id TEXT,name TEXT,updated_at_ms INTEGER);
CREATE TABLE project_roots(project_id TEXT,path TEXT);
INSERT INTO projects VALUES('p','Example',1);
INSERT INTO project_roots VALUES('p','folder-1');
CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,first_user_message TEXT,cwd TEXT,source TEXT,archived INTEGER,updated_at_ms INTEGER);
CREATE INDEX threads_updated ON threads(updated_at_ms DESC,id);
CREATE INDEX threads_archived ON threads(archived);`);
  const insert = source.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?)');
  source.transaction(() => {
    for (let i = 1; i <= total; i++) {
      const id = 'thread-' + i;
      const archived = i % 40 !== 0;
      const subagent = i % 9 === 0;
      insert.run(
        id,
        '',
        '',
        ('Message ' + i + ' ').padEnd(2200, 'x'),
        'folder-' + (i % 500),
        subagent ? 'subagent' : 'vscode',
        Number(archived),
        i
      );
      if (!subagent) (archived ? closed : open).push(id);
    }
  })();
} finally {
  source.close();
}
const db = new Database(join(run, 'data/daemon.db'), { messageSearchIndexFlushIntervalMs: 0 });
try {
  await db.initialize(createReactiveDatabase(db));
  const save = (rows: WorkSessionRow[]) =>
    db.gateway.call(workSessionWrites, 'saveSessions', rows, Date.now());
  const full = await db.readCodexSnapshotAsync(statePath, true);
  assert.equal(full.folders.length, 500);
  assert.equal(full.roots.length, 1);
  const reads: number[] = [];
  let unusedRows = 0;
  const adapter = createCodexDesktopAdapter({
    statePath,
    now: () => 100000000,
    readSnapshot: async (...args) => {
      const start = performance.now();
      const snapshot = await db.readCodexSnapshotAsync(...args);
      unusedRows += snapshot.folders.length + snapshot.roots.length;
      reads.push(performance.now() - start);
      console.log({
        readMs: reads.at(-1),
        threads: snapshot.threads.length,
        folders: snapshot.folders.length,
      });
      return snapshot;
    },
  } as CodexDesktopAdapterDeps);
  const expected = [...open, ...closed.slice(-500), closed[0]].sort(
    (a, b) => Number(b.slice(7)) - Number(a.slice(7))
  );
  for (let i = 0; i < 3; i++) {
    await save(
      [closed[0], closed[closed.length - 1]].map((id) => ({
        adapter: adapter.id,
        id,
        name: 'stale',
        lastActivityAt: 0,
        status: 'done',
      }))
    );
    const start = performance.now();
    const count = await syncWorkSessions([adapter], async (rows) => {
      assert.deepEqual(
        rows.map((r) => r.id),
        expected
      );
      assert.equal(rows.filter((r) => r.archived).length, 501);
      assert(rows.every((r) => r.name === ('Message ' + r.id.slice(7) + ' ').padEnd(80, 'x')));
      return save(rows);
    });
    console.log({ syncMs: performance.now() - start, count });
    assert.equal(count, i === 0 ? expected.length : 2);
  }
  console.log({ total, reads, unusedRows });
  assert.equal(unusedRows, 0);
  assert(reads.every((ms) => ms < 250), "Session sync read exceeded 250 ms");
} finally {
  await db.close();
}
