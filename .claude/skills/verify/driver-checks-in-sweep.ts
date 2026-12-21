import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoService } from '../../../packages/daemon/src/lib/neo/service.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
const data = join(run, 'data');
const home = join(run, 'home');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(!existsSync(join(data, 'daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));

const id = '55555555-5555-4555-8555-555555555555';
const registrations = join(home, '.claude/sessions');
const agents = join(run, 'claude-agents.json');
const project = join(home, '.claude/projects/-tmp-driver-checks');
mkdirSync(project, { recursive: true });
writeFileSync(
  join(project, `${id}.jsonl`),
  `${JSON.stringify({ type: 'user', sessionId: id, cwd: '/tmp/driver-checks', message: { role: 'user', content: 'hi' } })}\n`
);
writeFileSync(
  agents,
  JSON.stringify([{ id: 'bg1', kind: 'background', sessionId: id, status: 'busy', state: 'running', name: 'Live' }])
);
writeFileSync(join(run, 'bin/claude'), `#!/bin/sh\n[ "$1" = agents ] && exec cat "${agents}"\nexit 1\n`);
chmodSync(join(run, 'bin/claude'), 0o755);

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
  const deadline = performance.now() + 15_000;
  while (!(await met())) {
    assert(performance.now() < deadline, `timed out: ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
};
const jobs = (queue: string, status?: string) =>
  app.jobQueue.listJobs({ queue, ...(status ? { status: status as 'pending' } : {}) });
const nextSweep = async () => {
  await until('the next sweep to be queued', () => jobs(SWEEP, 'pending').length === 1);
  db.prepare("UPDATE job_queue SET run_at = 0 WHERE queue = ? AND status = 'pending'").run(SWEEP);
};
const listed = async () => {
  const reply = await hub.request<{ events: { ref?: { id: string }; status?: string }[] }>(
    'operation.invoke',
    { name: 'work.activity.read', input: { limit: 500 } }
  );
  return reply.events.find((event) => event.ref?.id === id)?.status;
};
const syncsAfterRegistration = async (pid: number) => {
  writeFileSync(join(registrations, `${pid}.json`), JSON.stringify({ pid, sessionId: id }));
  await new Promise((done) => setTimeout(done, 2_000));
  return jobs('work.sessions.sync.adapter').length;
};
try {
  assert.notEqual(app.server.port, 8399);
  hub.registerTransport(transport);
  await transport.initialize();
  await until('the session to be listed', async () => (await listed()) !== undefined);
  evidence.statusAtStartup = await listed();
  mkdirSync(registrations);
  evidence.syncsBeforeAnyCheck = await syncsAfterRegistration(424241);

  await nextSweep();
  await until('the first sweep to reach the todos', () => todoSweeps === 1);
  evidence.syncsWhileTodosAreSwept = await syncsAfterRegistration(424242);
  await nextSweep();
  await until('the overlapping run to finish', () => jobs(SWEEP, 'completed').length === 1);

  writeFileSync(agents, '[]');
  writeFileSync(join(registrations, '424243.json'), '{}');
  await until('the list to show the stopped session', async () => (await listed()) === 'stopped');
  evidence.statusAfterRegistrationChange = await listed();
  evidence.adapters = [
    ...new Set(jobs('work.sessions.sync.adapter').map(({ payload }) => payload.adapter)),
  ].sort();
  evidence.sweeps = {
    results: jobs(SWEEP, 'completed').map(({ result }) => result),
    stillSweeping: jobs(SWEEP, 'processing').length,
    todoSweeps,
  };
  assert.deepEqual(evidence, {
    statusAtStartup: 'running',
    syncsBeforeAnyCheck: 0,
    syncsWhileTodosAreSwept: 0,
    statusAfterRegistrationChange: 'stopped',
    adapters: ['claude-code', 'claude-desktop'],
    sweeps: { results: [{ refreshed: false }], stillSweeping: 1, todoSweeps: 1 },
  });
  console.log('driver checks in the todo sweep: PASS');
} finally {
  release.resolve();
  await transport.close();
  await app.cleanup();
  NeoService.prototype.refreshDriverWork = sweep;
  writeFileSync(join(run, 'evidence/driver-checks-in-sweep.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
}
