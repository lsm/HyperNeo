import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoService } from '../../../packages/daemon/src/lib/neo/service.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(!existsSync(join(data, 'daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));

const SWEEP = 'neo.work.driver.refresh';
const release = Promise.withResolvers<void>();
let todoSweeps = 0;
const sweep = NeoService.prototype.refreshDriverWork;
NeoService.prototype.refreshDriverWork = function (this: NeoService) {
  this.todoRunner.refresh = async () => {
    todoSweeps += 1;
    await release.promise;
  };
  return sweep.call(this);
};

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(data, 'daemon.db'), workspaceRoot: run }),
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
const db = app.db.getDatabase();
const until = async (what: string, met: () => boolean | Promise<boolean>) => {
  const deadline = performance.now() + 10_000;
  while (!(await met())) {
    assert(performance.now() < deadline, `timed out: ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
};
const jobs = (queue: string, status: string) => app.jobQueue.listJobs({ queue, status: status as 'pending' });
const nextSweep = () =>
  db.prepare("UPDATE job_queue SET run_at = 0 WHERE queue = ? AND status = 'pending'").run(SWEEP);
const listedName = async (id: string) => {
  const reply = await hub.request<{ events: { ref?: { id: string }; title?: string }[] }>(
    'operation.invoke',
    { name: 'work.activity.read', input: { limit: 500 } }
  );
  return reply.events.find((event) => event.ref?.id === id)?.title;
};
try {
  assert.notEqual(app.server.port, 8399);
  hub.registerTransport(transport);
  await transport.initialize();
  await until('the startup sync', () => jobs('work.sessions.sync', 'completed').length === 1);
  evidence.startupSyncRepeats = jobs('work.sessions.sync', 'pending').length;

  const at = new Date().toISOString();
  await app.db.createSession({
    id: 'slow-sweep',
    title: 'Before',
    workspacePath: run,
    createdAt: at,
    lastActiveAt: at,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  nextSweep();
  await until('the first sweep to reach the todos', () => todoSweeps === 1);
  evidence.nameBefore = await listedName('slow-sweep');

  db.prepare("UPDATE sessions SET title = 'After' WHERE id = 'slow-sweep'").run();
  await until('the next sweep to be queued', () => jobs(SWEEP, 'pending').length === 1);
  nextSweep();
  await until('the list to show the new name during the slow sweep', async () => {
    evidence.nameDuringSlowSweep = await listedName('slow-sweep');
    return evidence.nameDuringSlowSweep === 'After';
  });
  await until('the overlapping run to finish', () => jobs(SWEEP, 'completed').length === 1);
  evidence.overlap = {
    results: jobs(SWEEP, 'completed').map(({ result }) => result),
    stillSweeping: jobs(SWEEP, 'processing').length,
    todoSweeps,
  };

  release.resolve();
  await until('the slow sweep to finish', () => jobs(SWEEP, 'processing').length === 0);
  nextSweep();
  await until('the todos to be swept again', () => todoSweeps === 2);
  evidence.todoSweepsAfterRelease = todoSweeps;
  assert.deepEqual(evidence, {
    startupSyncRepeats: 0,
    nameBefore: 'Before',
    nameDuringSlowSweep: 'After',
    overlap: { results: [{ refreshed: false }], stillSweeping: 1, todoSweeps: 1 },
    todoSweepsAfterRelease: 2,
  });
  console.log('session sync during a slow sweep: PASS');
} finally {
  release.resolve();
  await transport.close();
  await app.cleanup();
  NeoService.prototype.refreshDriverWork = sweep;
  writeFileSync(join(run, 'evidence/session-sync-during-slow-sweep.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
}
