import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'));
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);

const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  createSocket: (url) => createLocalSocket(url),
});
const hub = new MessageHub({ defaultSessionId: 'global' });
hub.registerTransport(transport);
const replies: { name: string; input: unknown; value: unknown }[] = [];

async function invoke<T>(name: string, input: unknown = {}): Promise<T> {
  const value = await hub.request<T>('operation.invoke', { name, input });
  replies.push({ name, input, value });
  return value;
}

try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await transport.connect();
  assert.deepEqual(await invoke('neo.open', { projectId: 'missing' }), {
    ok: false,
    reason: 'Project not found.',
  });
  const opened = await invoke<{ ok: boolean; sessionId: string }>('neo.open');
  assert.equal(opened.ok, true);
  assert.match(opened.sessionId, /^neo:/);
  assert.deepEqual(await invoke('neo.restart'), { ok: true, sessionId: opened.sessionId });

  const snapshot = await invoke<{ ok: boolean; rev: string; sessionId: string }>('neo.snapshot');
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.sessionId, opened.sessionId);
  assert.match(snapshot.rev, /^[a-z0-9]+$/);
  const unchanged = await invoke<{ ok: boolean; unchanged: boolean; rev: string }>('neo.snapshot', {
    sinceRev: snapshot.rev,
  });
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.rev, snapshot.rev);

  assert.deepEqual(await invoke('neo.pack.read', { id: 'missing' }), {
    ok: false,
    reason: 'pack_not_found: no pack "missing" is installed.',
  });
  const pack = await invoke<{ ok: boolean; pack: { id: string }; instructions: string }>(
    'neo.pack.read',
    { id: 'delegation' }
  );
  assert.equal(pack.ok, true);
  assert.equal(pack.pack.id, 'delegation');
  assert(pack.instructions.length > 0);

  assert.deepEqual(await invoke('neo.session.link', { session: 'missing' }), {
    ok: false,
    reason: 'session_unavailable',
  });
  const link = await invoke<{ id: string; link: string }>('neo.session.link', {
    session: opened.sessionId,
  });
  assert.equal(link.id, opened.sessionId);
  assert.equal(link.link, `/session/${opened.sessionId}`);

  assert.deepEqual(await invoke('neo.front.set', { enabled: true }), {
    ok: false,
    reason: 'front_model_required',
  });
  assert.deepEqual(await invoke('neo.front.set', { enabled: false }), { ok: true });
  assert.deepEqual(await invoke('neo.matter.history', { before: { updatedAt: 1, id: 'cursor' } }), {
    ok: true,
    entries: [],
    nextCursor: null,
  });
  assert.deepEqual(
    await invoke('neo.todo.retarget', {
      todoId: 'missing',
      fromRef: { adapter: 'hyperneo', id: opened.sessionId },
    }),
    { ok: false, reason: 'not_found: no such todo.' }
  );
  console.log(`Neo RPC calls passed: ${replies.length} across ${new Set(replies.map(({ name }) => name)).size} routes`);
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(replies, null, 2));
  await transport.close();
  await app.cleanup();
}
