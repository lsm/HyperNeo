import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(!existsSync(join(data, 'daemon.db')));
const evidenceDir = join(run, 'evidence');
const folder = join(run, 'project');
mkdirSync(evidenceDir, { recursive: true });
mkdirSync(folder);
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(data, 'daemon.db'), workspaceRoot: run }),
    disableGoalProcessing: true,
    disableWorktrees: true,
  },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(data, 'local-rpc.credential')),
});
const evidence: Record<string, unknown> = {};
const reads = { places: 0, sessions: 0, projects: 0 };
const db = app.db.getDatabase();
const prepare = db.prepare.bind(db);
const settle = () => new Promise((done) => setTimeout(done, 20));
let tick = performance.now();
let lag = 0;
const timer = setInterval(() => {
  const now = performance.now();
  lag = Math.max(lag, now - tick - 10);
  tick = now;
}, 10);
try {
  assert.notEqual(app.server.port, 8399);
  hub.registerTransport(transport);
  await transport.initialize();
  const at = new Date().toISOString();
  for (let i = 0; i < 24; i++) {
    await app.db.createSession({
      id: `adapter-scan-${i}`,
      title: `Synthetic session ${i}`,
      workspacePath: folder,
      createdAt: at,
      lastActiveAt: at,
      status: i < 12 ? 'active' : 'archived',
      config: { queryMode: 'manual' },
      metadata: {
        messageCount: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalCost: 0,
        toolCallCount: 0,
      },
    });
  }
  db.prepare('INSERT INTO workspace_history (path, last_used_at) VALUES (?, ?)').run(folder, Date.now());

  db.prepare('INSERT INTO workspace_projects (id, name) VALUES (?, ?)').run('proof', 'Proof');
  db.prepare('INSERT INTO workspace_project_folders (path, project_id) VALUES (?, ?)').run(folder, 'proof');
  await settle();

  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  db.prepare = ((sql: string) => {
    const kind = sql.includes('SUM(open) AS openCount')
      ? 'places'
      : sql.includes('substr(id, 1, length(?2))')
        ? 'sessions'
        : sql.includes('JOIN workspace_project_folders f')
          ? 'projects'
          : null;
    if (kind && ++reads[kind] === 1) Atomics.wait(waitCell, 0, 0, 1200);
    return prepare(sql);
  }) as typeof db.prepare;
  lag = 0;
  const find = (includeClosed: boolean) =>
    hub.request<{
      places: {
        place: { folder?: string; toolProject?: { id: string; name: string } };
        openCount: number;
        archivedCount: number;
        work: { ref: { id: string } }[];
      }[];
    }>('operation.invoke', {
      name: 'work.find',
      input: { adapters: ['hyperneo'], folder, includeClosed, limit: 50, since: 0, localOnly: true },
    });
  const open = (await find(false)).places.find((group) => group.place.folder === folder);
  const closed = (await find(true)).places.find((group) => group.place.folder === folder);
  await settle();
  evidence.findLagMs = Math.round(lag);
  evidence.find = {
    open: open?.work.length,
    includingClosed: closed?.work.length,
    project: open?.place.toolProject,
    openCount: open?.openCount,
    archivedCount: open?.archivedCount,
  };

  const beforeSync = reads.sessions;
  lag = 0;
  const job = app.jobQueue.enqueue({
    queue: 'work.sessions.sync.adapter',
    payload: { adapter: 'hyperneo' },
    runAt: Date.now(),
  });
  const deadline = performance.now() + 15_000;
  for (;;) {
    const status = app.jobQueue.getJob(job.id)?.status;
    if (status === 'completed') break;
    assert(status === 'pending' || status === 'processing', `sync job ${status}`);
    assert(performance.now() < deadline, 'session sync did not complete');
    await settle();
  }
  await settle();
  const count = prepare("SELECT count(*) AS total FROM work_sessions WHERE adapter = 'hyperneo' AND id LIKE 'adapter-scan-%'").get() as { total: number };
  evidence.sync = { sessions: count.total, lagMs: Math.round(lag), mainScans: reads.sessions - beforeSync };
  evidence.mainReads = reads;
  assert.deepEqual(evidence.find, {
    open: 12,
    includingClosed: 24,
    project: { id: 'hyperneo:proof', name: 'Proof' },
    openCount: 12,
    archivedCount: 12,
  });
  assert.equal(count.total, 24);
  assert.deepEqual(reads, { places: 0, sessions: 0, projects: 0 });
  assert((evidence.findLagMs as number) < 1000 && lag < 1000, 'daemon timer lag reached one second');
  console.log('hyperneo adapter scans: PASS');
} finally {
  clearInterval(timer);
  db.prepare = prepare;
  await transport.close();
  await app.cleanup();
  writeFileSync(join(evidenceDir, 'adapter-scans.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
}
