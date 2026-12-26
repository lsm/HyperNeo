import { hostname } from 'node:os';
import { closeSync, openSync, renameSync } from 'node:fs';
import { prepareWorkerSandbox } from '../../../packages/daemon/src/lib/drivers/worker-sandbox.ts';
import { workStartedSessionWrites } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const evidence: Record<string, unknown> = {};

const config = () => getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') });
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let ws: WebSocket | undefined;
async function rpc(method: string, data: unknown) {
  ws = createLocalSocket(`ws://127.0.0.1:${app!.server.port}/ws`);
  await new Promise<void>((done, fail) => {
    ws!.onopen = () => done();
    ws!.onerror = () => fail(new Error('connection failed'));
  });
  const reply = await new Promise<Record<string, unknown>>((done, fail) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => fail(new Error(`${method} timed out`)), 30000);
    ws!.onmessage = (event) => {
      const response = JSON.parse(String(event.data));
      if (response.id !== id && response.requestId !== id) return;
      clearTimeout(timer);
      done(response);
    };
    ws!.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method, data, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  ws.close();
  ws = undefined;
  return reply;
}

try {
  app = await createDaemonApp({ config: config(), verbose: false });
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);

  const now = new Date().toISOString();
  const managed = join(run, 'managed');
  mkdirSync(join(managed, '.git'), { recursive: true });
  const { HYPERNEO_BUILDS: builds, TMPDIR: scratch } = await prepareWorkerSandbox(managed);
  const output = join(builds, 'compiled.o');
  writeFileSync(output, 'object');
  writeFileSync(join(scratch, 'compiled.pcm'), 'module');
  for (const id of ['first', 'second']) {
    await app.db.createSession({
      id, title: id, workspacePath: managed, createdAt: now, lastActiveAt: now,
      status: 'active', config: { queryMode: 'manual' },
      metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
    });
    await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', { adapter: 'hyperneo', id }, managed, {
      startedBy: 'fixture', machine: hostname(), folder: managed, harness: 'hyperneo',
    });
  }
  const archiveOwner = async (sessionId: string) => {
    const reply = await rpc('session.archive', { sessionId, confirmed: true });
    assert(!reply.error, JSON.stringify(reply));
  };
  await archiveOwner('first');
  assert(existsSync(output) && existsSync(scratch));
  const fd = openSync(output, 'r');
  try {
    await archiveOwner('second');
    assert(existsSync(output));
    assert(!existsSync(scratch), 'last archive left idle worker scratch');
  } finally {
    closeSync(fd);
  }
  const backup = join(builds, 'source.swift.keep');
  writeFileSync(backup, 'draft');
  const sweep = async () => {
    const reply = await rpc('work.cleanup.sweep', {});
    assert(!reply.error, JSON.stringify(reply));
  };
  await sweep();
  assert.equal(readFileSync(backup, 'utf8'), 'draft');
  renameSync(backup, join(managed, 'draft'));
  await sweep();
  assert(!existsSync(builds) && existsSync(managed));
  evidence.outputs = { removed: 2, sharedKept: true, openKept: true, backupKept: true };

} finally {
  ws?.close();
  await app?.cleanup();
  writeFileSync(join(run, 'evidence/worker-output-ownership.json'), JSON.stringify(evidence, null, 2));
}
process.exit(0);
