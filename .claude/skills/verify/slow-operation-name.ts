import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { startDaemonLagDiagnostics } from '../../../packages/daemon/src/lib/event-loop-lag.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'data'), { recursive: true });
const logs = join(run, 'logs');
const app = await createDaemonApp({
  config: {
    ...getConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(run, 'data/daemon.db'),
      structuredLogFilePath: join(logs, 'daemon.jsonl'),
    }),
    disableWorktrees: true,
  },
  standalone: true,
  verbose: false,
});
const stop = startDaemonLagDiagnostics(app.messageHub, () => {});
const secret = 'synthetic private words';
const id = crypto.randomUUID();
const offHold = app.messageHub.onMessage((message, direction) => {
  if (direction === 'in' && message.id === id)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_300);
});
let socket: WebSocket | undefined;
try {
  assert.notEqual(app.server.port, 8399);
  socket = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  const client = socket;
  await new Promise<void>((done, fail) => {
    client.onopen = () => done();
    client.onerror = () => fail(new Error('socket failed'));
  });
  await new Promise<void>((done, fail) => {
    const timer = setTimeout(() => fail(new Error('no reply')), 30_000);
    client.onmessage = (event) => {
      if (JSON.parse(String(event.data)).requestId !== id) return;
      clearTimeout(timer);
      done();
    };
    client.send(
      JSON.stringify({
        id,
        type: 'REQ',
        sessionId: 'global',
        method: 'operation.invoke',
        data: { name: 'work.find', input: { text: secret } },
        timestamp: new Date().toISOString(),
        version: '1.0.0',
      })
    );
  });
  await new Promise((done) => setTimeout(done, 1_500));
} finally {
  socket?.close();
  offHold();
  stop();
  await app.cleanup();
}

const archive = join(logs, 'lag-archive');
const files = readdirSync(archive).map((name) => join(archive, name));
const archived = files.map((path) => readFileSync(path, 'utf8')).join('');
const replies = archived
  .split('\n')
  .filter((line) => line.includes('"message":"request.slow_reply"'))
  .map((line) => JSON.parse(line).metadata)
  .filter((reply) => reply.requestId === id);
const tally = spawnSync(
  process.execPath,
  [join(import.meta.dirname, '../../../scripts/daemon-lag-tally.ts'), ...files],
  { encoding: 'utf8' }
);
process.stdout.write(`${JSON.stringify(replies)}\n${tally.stdout}`);
assert.equal(tally.status, 0);
assert(replies.length >= 1, 'the slow request should be archived');
assert(
  replies.every((reply) => reply.method === 'operation.invoke:work.find'),
  'the archive should name the slow operation'
);
assert(tally.stdout.includes('operation.invoke:work.find'), 'the tally should name it too');
assert(!archived.includes(secret), 'the request input must stay out of the archive');
