import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { installClaudeNativeWrites } from '../../../packages/daemon/src/lib/drivers/claude-native-writes.ts';
import { collectDaemonScratch } from '../../../packages/daemon/src/lib/drivers/daemon-scratch.ts';
import { AgentChildProcessRepository } from '../../../packages/daemon/src/storage/repositories/agent-child-process-repository.ts';
import { workerWorkLocations } from '../../../packages/daemon/src/lib/work-locations.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const evidence: Record<string, unknown> = {};
const install: (root: string, roots: string[], daemonOwned?: boolean) => Promise<void> = installClaudeNativeWrites;
const ownerPath = (root: string) => join(run, 'data/work/scratch-owners', `${basename(workerWorkLocations(root).scratch)}.json`);
async function fixture(name: string, owned = true, empty = false) {
  const root = join(run, 'workers', name);
  mkdirSync(join(root, '.git'), { recursive: true });
  await install(root, [root], owned);
  if (empty) rmdirSync(workerWorkLocations(root).cache);
  else writeFileSync(join(workerWorkLocations(root).scratch, 'synthetic-temp.txt'), name);
  return root;
}
const config = () => getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') });
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let ws: WebSocket | undefined;
async function rpc(method: string, data: unknown) {
  ws = createLocalSocket(`ws://127.0.0.1:${app!.server.port}/ws`);
  await new Promise<void>((done, fail) => { ws!.onopen = () => done(); ws!.onerror = () => fail(new Error('connection failed')); });
  return await new Promise<Record<string, unknown>>((done, fail) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => fail(new Error(`${method} timed out`)), 30000);
    ws!.onmessage = (event) => {
      const response = JSON.parse(String(event.data));
      if (response.id !== id && response.requestId !== id) return;
      clearTimeout(timer); done(response);
    };
    ws!.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method, data, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
}

try {
  app = await createDaemonApp({ config: config(), verbose: false });
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const sdk = await fixture('sdk');
  const desktop = await fixture('desktop', false);
  assert(existsSync(ownerPath(sdk)), 'SDK scratch must have an authoritative owner record');
  assert(!existsSync(ownerPath(desktop)), 'Desktop scratch must remain unclaimed');
  const now = new Date().toISOString();
  await app.db.createSession({ id: 'synthetic-scratch', title: 'Scratch proof', workspacePath: sdk, createdAt: now, lastActiveAt: now, status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  const reply = await rpc('session.archive', { sessionId: 'synthetic-scratch', confirmed: true });
  assert(!reply.error, JSON.stringify(reply));
  assert.equal(readFileSync(join(workerWorkLocations(sdk).scratch, 'synthetic-temp.txt'), 'utf8'), 'sdk');
  evidence.archive = reply;
  ws.close(); ws = undefined;
  const shutdown = await fixture('shutdown', true, true);
  const childLive = await fixture('child-live');
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(exited.status, 0);
  const childOwnerPath = ownerPath(childLive);
  const childOwner = JSON.parse(readFileSync(childOwnerPath, 'utf8'));
  childOwner.pid = exited.pid;
  childOwner.createdAt = Date.now() - 25 * 60 * 60 * 1000;
  writeFileSync(childOwnerPath, JSON.stringify(childOwner));
  const renewed = await fixture('renewed-live-child');
  const renewedPath = ownerPath(renewed);
  const renewedOwner = JSON.parse(readFileSync(renewedPath, 'utf8'));
  renewedOwner.pid = exited.pid;
  renewedOwner.createdAt = Date.now() - 25 * 60 * 60 * 1000;
  writeFileSync(renewedPath, JSON.stringify(renewedOwner));
  await install(renewed, [renewed], true);
  await new AgentChildProcessRepository(app.db.getDatabase()).record({ pid: process.pid, daemonPid: exited.pid, sessionId: 'synthetic-live-child', command: 'synthetic-proof', startedAt: Date.now() });
  await app.cleanup(); app = undefined;
  assert(!existsSync(workerWorkLocations(shutdown).scratch), 'daemon shutdown must remove its own scratch');
  assert(existsSync(workerWorkLocations(desktop).scratch), 'daemon shutdown must retain Desktop scratch');
  assert(existsSync(workerWorkLocations(renewed).scratch), 'shutdown must preserve renewed scratch with a live child of its previous owner');
  evidence.shutdown = { ownRemoved: true, desktopRetained: true, previousOwnerChildRetained: true };
  const stale = await fixture('stale', true, true);
  const recent = await fixture('recent');
  const live = await fixture('live');
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(dead.status, 0);
  for (const root of [stale, recent, live]) {
    const path = ownerPath(root);
    const owner = JSON.parse(readFileSync(path, 'utf8'));
    owner.pid = root === live ? process.pid : dead.pid;
    owner.createdAt = Date.now() - (root === recent ? 1000 : 25 * 60 * 60 * 1000);
    writeFileSync(path, JSON.stringify(owner));
  }
  app = await createDaemonApp({ config: config(), verbose: false });
  await app.jobProcessor.stop();
  assert(!existsSync(workerWorkLocations(stale).scratch), 'startup must reclaim old scratch with a dead owner');
  assert(existsSync(workerWorkLocations(recent).scratch), 'startup must retain recent scratch');
  assert(existsSync(workerWorkLocations(live).scratch), 'startup must retain scratch with a live owner');
  assert(existsSync(workerWorkLocations(desktop).scratch), 'startup must retain unmarked Desktop scratch');
  assert(existsSync(workerWorkLocations(childLive).scratch), 'startup must retain scratch with a live recorded SDK child');
  evidence.startup = { liveSdkChildRetained: true, staleDeadRemoved: true, recentRetained: true, liveRetained: true, desktopRetained: true };
  await app.cleanup(); app = undefined;
  if (process.platform === 'darwin') {
    process.env.HYPERNEO_WORKER_ROOT = relative(process.cwd(), join(run, 'relative-output-root'));
    app = await createDaemonApp({ config: config(), verbose: false });
    await app.jobProcessor.stop();
    const relativeWorker = await fixture('relative-worker-root', true, true);
    const relativeScratch = workerWorkLocations(relativeWorker).scratch;
    assert(existsSync(relativeScratch));
    await app.cleanup(); app = undefined;
    const relativeScratchRemoved = !existsSync(relativeScratch);
    const privateRoot = join(run, 'home', 'Documents', 'worker-outputs');
    process.env.HYPERNEO_WORKER_ROOT = privateRoot;
    app = await createDaemonApp({ config: config(), verbose: false });
    await app.jobProcessor.stop();
    const protectedWorker = await fixture('protected-empty-scratch', true, true);
    const scratch = workerWorkLocations(protectedWorker).scratch;
    assert(existsSync(scratch));
    const errors: unknown[] = [];
    await collectDaemonScratch(false, [], (error) => errors.push(error));
    await app.cleanup(); app = undefined;
    assert(existsSync(scratch), 'Daemon shutdown must skip a scratch root in a personal folder');
    assert(existsSync(ownerPath(protectedWorker)), 'Keep the owner record so a later cleanup can retry');
    const record = ownerPath(protectedWorker);
    const owner = JSON.parse(readFileSync(record, 'utf8'));
    owner.pid = dead.pid;
    owner.createdAt = Date.now() - 25 * 60 * 60 * 1000;
    writeFileSync(record, JSON.stringify(owner));
    const alias = join(run, 'private-output-alias');
    symlinkSync(privateRoot, alias);
    process.env.HYPERNEO_WORKER_ROOT = alias;
    app = await createDaemonApp({ config: config(), verbose: false });
    await app.jobProcessor.stop();
    assert(existsSync(scratch), 'Daemon startup must skip a symlink to a personal scratch root');
    assert(existsSync(record), 'Keep the owner record after a skipped startup check');
    await app.cleanup(); app = undefined;
    evidence.privateScratchKept = true;
    assert.deepEqual({ relativeScratchRemoved, privateCleanupErrors: errors.length },
      { relativeScratchRemoved: true, privateCleanupErrors: 0 });
    evidence.relativeScratchRemoved = relativeScratchRemoved;
  }
  evidence.passed = true;
  console.log('PASS archive preserves scratch contents; startup and shutdown remove only eligible empty scratch');
} finally {
  ws?.close();
  await app?.cleanup();
  writeFileSync(join(run, 'evidence/daemon-owned-scratch.json'), JSON.stringify(evidence, null, 2));
}
process.exit(0);
