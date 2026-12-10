import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { WebSocketServer } from 'ws';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const run = process.argv[2];
assert(run);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const control = join(run, 'home/.codex/app-server-control');
const evidence = join(run, 'evidence');
mkdirSync(control, { recursive: true });
mkdirSync(evidence);
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
const rollout = join(run, 'rollout.jsonl');
const ref = { adapter: 'codex-desktop', id: 'synthetic' };
const turnId = 'turn-1';
const marker = (type: string, turn_id: string) =>
  JSON.stringify({ type: 'event_msg', payload: { type, turn_id } }) + '\n';
const codex = new Database(join(control, '../state_5.sqlite'));
codex.exec(`
  CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
    cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, git_branch TEXT);
  CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
  CREATE TABLE project_roots (project_id TEXT, path TEXT, position INTEGER);
`);
codex
  .prepare("INSERT INTO threads VALUES (?, 'Synthetic', '', '', ?, 'desktop', 0, ?, ?, NULL)")
  .run(ref.id, run, Date.now(), rollout);
codex.close();

const notStopped = { ok: true, value: { stopped: false } };
const errorMessage = 'interrupt rejected';
const cases = [
  {
    name: 'app-owned',
    error: 'thread not found: synthetic',
    rolloutAfter: null,
    expected: {
      ok: false,
      reason: 'unsupported',
      detail: 'Codex Desktop runs thread synthetic itself; stop it in the app.',
    },
  },
  {
    name: 'still-active',
    error: errorMessage,
    rolloutAfter: null,
    expected: { ok: false, reason: 'not_delivered', detail: `turn/interrupt: {"code":-32600,"message":"${errorMessage}"}` },
  },
  {
    name: 'replaced',
    error: errorMessage,
    rolloutAfter: marker('task_started', 'turn-2'),
    expected: notStopped,
  },
  {
    name: 'ended',
    error: errorMessage,
    rolloutAfter: marker('task_complete', turnId),
    expected: notStopped,
  },
];

const http = createServer();
const peer = new WebSocketServer({ server: http });
const interrupts: unknown[] = [];
const replies: unknown[] = [];
let current: (typeof cases)[number] | undefined;
peer.on('connection', (socket) => {
  socket.on('message', (bytes) => {
    const request = JSON.parse(String(bytes));
    if (request.method === 'turn/interrupt' && current) {
      interrupts.push(request.params);
      if (current.rolloutAfter !== null) writeFileSync(rollout, current.rolloutAfter);
      socket.send(JSON.stringify({ id: request.id, error: { code: -32600, message: current.error } }));
    } else if (request.id !== undefined) {
      socket.send(JSON.stringify({ id: request.id, result: {} }));
    }
  });
});
await new Promise<void>((ready) => http.listen(join(control, 'app-server-control.sock'), ready));

try {
  const app = await createDaemonApp({
    config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    verbose: false,
  });
  const hub = new MessageHub({ defaultSessionId: 'global' });
  let closed = Promise.resolve();
  const transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (url) => {
      const socket = createLocalSocket(url);
      closed = new Promise<void>((done) => {
        socket.addEventListener('close', () => done(), { once: true });
      });
      return socket;
    },
  });
  try {
    assert.notEqual(app.server.port, 8399);
    await app.spaceRuntimeService.ready();
    await app.jobProcessor.stop();
    hub.registerTransport(transport);
    await transport.connect();
    for (current of cases) {
      writeFileSync(rollout, marker('task_started', turnId));
      const before = interrupts.length;
      const result = await hub.request('operation.invoke', {
        name: 'work.stop',
        input: { ref },
      });
      replies.push({ name: current.name, result });
      assert.deepEqual(result, current.expected);
      assert.deepEqual(interrupts.slice(before), [{ threadId: ref.id, turnId }]);
    }
    console.log(`work.stop cases passed: ${replies.length}. Interrupt requests: ${interrupts.length}.`);
  } finally {
    await transport.close();
    await closed;
    hub.cleanup();
    await app.cleanup();
  }
} finally {
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify({ replies, interrupts }, null, 2));
  for (const socket of peer.clients) socket.terminate();
  await new Promise<void>((closed) => peer.close(() => closed()));
  await new Promise<void>((closed) => http.close(() => closed()));
}
