import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readNeoSessionSource } from '../../../packages/daemon/src/lib/neo/session-open-source.ts';
import { SessionLinkRetry } from '../../../packages/daemon/src/lib/neo/session-link-retry.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { remoteDaemons } from '../../../packages/daemon/src/lib/remote-daemons/registry.ts';

const run = process.argv.at(-1)!;
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(data, 'daemon.db') }),
  verbose: false,
});
assert.notEqual(app.server.port, 8399);

const local = { adapter: 'claude-desktop', id: 'synthetic-worker' };
const worker = { ...local, daemon: 'fixture-peer' };
const fresh = 'https://claude.ai/code/session_SyntheticFresh';
const stale = 'https://claude.ai/code/session_SyntheticStale';
const requests: unknown[] = [];
const observed: Record<string, unknown> = {};
let connected = true;
const peer = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: (request, server) =>
    server.upgrade(request) ? undefined : new Response('upgrade', { status: 400 }),
  websocket: {
    message(socket, bytes) {
      const call = JSON.parse(String(bytes));
      if (call.type !== 'REQ') return;
      const isEnsure = call.data.name === 'work.remoteControl';
      if (isEnsure) requests.push(call.data.input.ref);
      const value = isEnsure
        ? connected
          ? { delivered: true, state: 'on', url: fresh }
          : { delivered: false, state: 'connecting' }
        : {
            ref: local,
            title: local.id,
            place: { machine: 'synthetic', name: 'Synthetic Desktop' },
            lastActivityAt: 1,
            status: 'done',
            remoteControl: 'on',
            remoteLink: stale,
          };
      socket.send(JSON.stringify({
        ...call, id: crypto.randomUUID(), requestId: call.id, type: 'RSP',
        data: { ok: true, value },
      }));
    },
  },
});
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await remoteDaemons.attach(worker.daemon, `ws://127.0.0.1:${peer.port}/ws`);
  const read: Parameters<typeof readNeoSessionSource>[2] = (name, input) =>
    invokeOperation(app.sessionManager.getOperationRegistry(), name, input, { source: 'internal' });
  const source = async (follow: boolean) =>
    (await readNeoSessionSource(worker, () => null, read, follow, undefined, true)).source;
  const plain = await source(false);
  observed.plain = plain;
  assert.equal(plain?.link, null, 'A plain Desktop link read must withhold the stale bridge');
  assert.equal(plain.remoteControl, 'on');
  assert.equal(requests.length, 0);
  const first = await source(true);
  observed.first = first;
  assert.equal(first?.link, fresh);
  connected = false;
  const second = await source(true);
  observed.second = second;
  assert.equal(second?.link, null);
  assert.equal(second.remoteControl, 'connecting');
  assert.deepEqual(requests, [local, local]);
  const recovered = Promise.withResolvers<Awaited<ReturnType<typeof source>>>();
  const watchdog = setTimeout(() => recovered.reject(new Error('Retry did not run')), 3_000);
  const retry = new SessionLinkRetry(
    async (ref) => ref.daemon === worker.daemon,
    async () => {
      const result = await source(true);
      recovered.resolve(result);
      return result?.remoteControl === 'on' ? 'on' : 'connecting';
    },
    recovered.reject,
    () => 20
  );
  try {
    retry.observe(worker, 'connecting');
    retry.observe(worker, 'connecting');
    connected = true;
    const after = await recovered.promise;
    observed.recovered = after;
    assert.equal(after?.link, fresh);
    assert.equal(after.remoteControl, 'on');
    assert.deepEqual(requests, [local, local, local]);
  } finally {
    clearTimeout(watchdog);
    retry.dispose();
  }
  console.log('Checked Desktop sources: 1 URL-free read, 2 routed follows, 1 recovery retry, 2 confirmed URLs.');
} finally {
  await remoteDaemons.detach(worker.daemon);
  peer.stop(true);
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ observed, requests }, null, 2));
}
