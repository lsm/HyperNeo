import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { mock } from 'bun:test';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const [run] = process.argv.slice(2);
const data = join(run, 'data');
const desktop = join(data, 'desktop');
const workers = join(desktop, 'workers');
const worker = join(workers, 'fixture');
const marker = join(worker, 'stopped');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
const driver = spawn('/usr/bin/true');
assert.deepEqual(await once(driver, 'close'), [0, null]);
const record = JSON.stringify({
  pid: driver.pid,
  startedAt: { seconds: 1, microseconds: 0 },
});
const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db') }),
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(data, 'local-rpc.credential')),
});
const paths = new Map([
  [desktop, 'desktop'],
  [workers, 'workers'],
  [worker, 'worker'],
  [marker, 'marker'],
]);
const synced: string[] = [];
const notifications: { request: unknown; synced: string[] }[] = [];
const host = createServer((client) => {
  client.once('data', (line) => {
    const request = JSON.parse(String(line));
    if (request.action === 'stop') {
      notifications.push({ request, synced: [...synced] });
      fs.writeFileSync(join(worker, 'driver.json'), record, { mode: 0o600 });
    }
    client.end('{}\n');
  });
});
const sockets = new Set<Socket>();
host.on('connection', (client) => {
  sockets.add(client);
  client.once('close', () => sockets.delete(client));
});
let syncCalls = 0;
let asyncCalls = 0;
let maxGapMs = 0;
try {
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  fs.mkdirSync(desktop, { mode: 0o700 });
  host.listen(join(desktop, process.platform === 'darwin' ? 'control.sock' : 'control'));
  await once(host, 'listening');
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();

  const openSync = fs.openSync;
  const fsyncSync = fs.fsyncSync;
  const closeSync = fs.closeSync;
  const open = fsp.open;
  const descriptors = new Map<number, string>();
  mock.module('node:fs', () => ({
    ...fs,
    openSync(...args: Parameters<typeof openSync>) {
      const fd = openSync(...args);
      const label = paths.get(String(args[0]));
      if (label) descriptors.set(fd, label);
      return fd;
    },
    fsyncSync(fd: number) {
      const label = descriptors.get(fd);
      if (label === 'marker') {
        syncCalls++;
        Bun.sleepSync(1200);
      }
      fsyncSync(fd);
      if (label) synced.push(label);
    },
    closeSync(fd: number) {
      descriptors.delete(fd);
      closeSync(fd);
    },
  }));
  mock.module('node:fs/promises', () => ({
    ...fsp,
    async open(...args: Parameters<typeof open>) {
      const file = await open(...args);
      const label = paths.get(String(args[0]));
      if (label) {
        const sync = file.sync.bind(file);
        file.sync = async () => {
          if (label === 'marker') {
            asyncCalls++;
            await Bun.sleep(1200);
          }
          await sync();
          synced.push(label);
        };
      }
      return file;
    },
  }));
  let previous = performance.now();
  const tick = () => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - previous);
    previous = now;
  };
  const timer = setInterval(tick, 5);
  const stop = () =>
    hub.request<{ state: string }>('operation.invoke', {
      name: 'desktop.stop',
      input: { worker: 'fixture' },
    });
  try {
    const replies = await Promise.all([stop(), stop()]);
    tick();
    assert.deepEqual(replies, [{ state: 'stopped' }, { state: 'stopped' }]);
    assert.equal((await hub.request<{ status: string }>('system.health', {})).status, 'ok');
    assert.equal(notifications.length, 2);
    for (const notification of notifications) {
      assert.deepEqual(notification.request, { action: 'stop', worker: 'fixture' });
      assert.deepEqual(notification.synced.slice(0, 4), ['desktop', 'workers', 'marker', 'worker']);
    }
    assert.equal(fs.statSync(marker).mode & 0o777, 0o600);
    assert(maxGapMs < 500, 'A slow marker sync blocked the daemon event loop');
    assert.equal(syncCalls, 0);
    assert.equal(asyncCalls, 1);
  } finally {
    clearInterval(timer);
  }
  console.log('PASS: two stop replies, two durable host notifications, responsive daemon');
} finally {
  mock.restore();
  for (const socket of sockets) socket.destroy();
  if (host.listening) await new Promise<void>((resolve) => host.close(() => resolve()));
  await transport.close();
  await app.cleanup();
  const evidence = { syncCalls, asyncCalls, maxGapMs, notifications };
  console.log(JSON.stringify(evidence));
  fs.mkdirSync(join(run, 'evidence'));
  fs.writeFileSync(join(run, 'evidence/desktop-stop.json'), JSON.stringify(evidence, null, 2));
}
