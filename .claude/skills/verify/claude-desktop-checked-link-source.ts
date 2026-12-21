import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { remoteDaemons } from '../../../packages/daemon/src/lib/remote-daemons/registry.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';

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
let supportsOpenWithoutHelper = false;
const rechecked = Promise.withResolvers<void>();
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
      if (isEnsure) {
        assert.equal(call.data.input.withoutHelper, true);
        requests.push(call.data.input.ref);
        if (requests.length === 3 || requests.length === 4) {
          socket.send(JSON.stringify({
            ...call, id: crypto.randomUUID(), requestId: call.id, type: 'RSP',
            error: 'Synthetic owner transport error',
          }));
          return;
        }
        if (requests.length === 5) rechecked.resolve();
      }
      const value = call.data.name === 'work.adapters'
        ? [{ id: local.adapter, capabilities: [], ...(supportsOpenWithoutHelper && { supportsOpenWithoutHelper }) }]
        : isEnsure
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
  const call = async <T>(name: string, input: unknown) => {
    const result = await invokeOperation(app.sessionManager.getOperationRegistry(), name, input, { source: 'rpc', principal: 'local' });
    assert.equal(result.kind, 'completed');
    return result.value as T;
  };
  const { sessionId } = await call<{ sessionId: string }>('neo.open', {});
  const store = new NeoAskTodoRepository(app.db.getDatabase());
  store.openMatter({
    id: 'check-recovery', sessionId, projectId: null, originMessageId: null,
    title: 'Connected worker', request: 'Follow the attached worker', createdAt: Date.now(),
  });
  const source = (follow: boolean) => call<{ link: string | null; remoteControl: string }>(
    follow ? 'neo.session.follow' : 'neo.session.link', { session: worker }
  );
  const plain = await source(false);
  observed.plain = plain;
  assert.equal(plain?.link, null, 'A plain Desktop link read must withhold the stale bridge');
  assert.equal(plain.remoteControl, 'on');
  assert.equal(requests.length, 0);
  const legacy = await call<{ ok: boolean; detail: string }>('neo.session.follow', { session: worker });
  assert.equal(legacy.ok, false);
  assert.match(legacy.detail, /Update the owning daemon/);
  assert.equal(requests.length, 0);
  supportsOpenWithoutHelper = true;
  const first = await source(true);
  observed.first = first;
  assert.equal(first?.link, fresh);
  store.askQuestion('recovery-card', 'check-recovery', {
    kind: 'reply', text: 'Keep this card open', sourceSession: {
      ...worker, name: local.id, label: local.id, provider: 'Claude', link: null,
    },
  }, Date.now());
  connected = false;
  const second = await source(true);
  observed.second = second;
  assert.equal(second?.link, null);
  assert.equal(second.remoteControl, 'connecting');
  assert.deepEqual(requests, [local, local]);
  const unavailable = await call<{ ok: boolean; reason: string; detail: string }>(
    'neo.session.follow', { session: worker }
  );
  observed.unavailable = unavailable;
  assert.deepEqual(unavailable, {
    ok: false,
    reason: 'session_unavailable',
    detail: 'Could not reach the daemon that owns this session.',
  });
  const watchdog = setTimeout(() => rechecked.reject(new Error('Retry ended after a transient failure')), 195_000);
  try {
    connected = true;
    await rechecked.promise;
    assert.deepEqual(requests, [local, local, local, local, local]);
    const after = await source(false);
    observed.recovered = after;
    assert.equal(after?.link, null);
    assert.equal(after.remoteControl, 'on');
  } finally {
    clearTimeout(watchdog);
  }
  console.log('Attached Desktop link: 3 routed follows, 2 automatic retries, and recovery after a transient owner failure.');
} finally {
  await remoteDaemons.detach(worker.daemon);
  peer.stop(true);
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ observed, requests }, null, 2));
}
