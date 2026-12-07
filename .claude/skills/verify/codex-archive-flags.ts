import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { workSessionWrites } from '../../../packages/daemon/src/storage/repositories/work-session-repository.ts';

const run = resolve(process.argv.at(-1)!);
const home = join(run, 'home');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(home, '.codex'), { recursive: true });
const statePath = join(home, '.codex/state_5.sqlite');
const native = new Database(statePath);
try {
  native.exec(`
    CREATE TABLE projects(id TEXT, name TEXT, updated_at_ms INTEGER);
    CREATE TABLE project_roots(project_id TEXT, path TEXT);
    CREATE TABLE threads(id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
      cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER);
  `);
  const thread = native.prepare("INSERT INTO threads VALUES (?, ?, '', '', ?, 'vscode', ?, ?)");
  native.transaction(() => {
    for (let n = 0; n < 500; n++) {
      thread.run(`recent-${n}`, 'Recent', home, 1, 100 + n);
    }
    thread.run('stale', 'Archived outside the scan', home, 1, 2);
    thread.run('unindexed', 'Unindexed old archive', home, 1, 1);
    thread.run('open', 'Open thread', home, 0, 3);
  })();
} finally {
  native.close();
}
const digest = () => createHash('sha256').update(readFileSync(statePath)).digest('hex');
const nativeHash = digest();
const app = await createDaemonApp({
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: home }), disableWorktrees: true },
  verbose: false,
});
const evidence: Record<string, unknown> = {};
try {
  await app.spaceRuntimeService.ready();
  const adapter = 'codex-desktop';
  await app.db.gateway.call(workSessionWrites, 'saveSessions', [
    { adapter, id: 'stale', name: 'Old cached name', status: 'done', lastActivityAt: 2 },
    { adapter, id: 'missing', name: 'Unmatched cached thread', status: 'done', lastActivityAt: 1 },
  ], Date.now());

  const sync = async () => {
    const job = app.jobQueue.enqueue({ queue: 'work.sessions.sync.adapter', payload: { adapter } });
    const deadline = Date.now() + 15_000;
    const status = () => app.jobQueue.getJob(job.id)?.status;
    while (status() !== 'completed' && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.equal(status(), 'completed');
  };
  await sync();
  const db = app.db.getDatabase();
  const rows = db.prepare(`SELECT id, name, archived, status, change_seq AS seq FROM work_sessions
     WHERE adapter = ? AND id NOT LIKE 'recent-%' ORDER BY id`).all(adapter);
  const recent = db.prepare("SELECT COUNT(*) AS count FROM work_sessions WHERE adapter = ? AND id LIKE 'recent-%'")
    .get(adapter) as { count: number };
  Object.assign(evidence, { rows, recent: recent.count, nativeUnchanged: nativeHash === digest() });
  assert.equal(recent.count, 500);
  assert.deepEqual(rows.map(({ id, archived }) => [id, archived]), [
    ['missing', 0],
    ['open', 0],
    ['stale', 1],
  ]);
  const stale = rows.find(({ id }) => id === 'stale');
  assert.equal(stale?.status, 'stopped');
  assert.equal(stale?.name, 'Archived outside the scan');
  await sync();
  assert.equal(db.prepare("SELECT change_seq AS seq FROM work_sessions WHERE adapter = ? AND id = 'stale'").get(adapter)?.seq, stale.seq);
  assert.equal(evidence.nativeUnchanged, true);
  console.log('PASS: sync corrected the stale Codex archive flag, preserved the 500 recent archives, and left the native store unchanged.');
} finally {
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/codex-archive-flags.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
