import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
const codex = join(run, 'home/.codex');
for (const dir of ['data', 'bin', 'evidence', 'workspace', 'home/.codex/app-server-control'])
  mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/ps'), '#!/bin/sh\n', { mode: 0o700 });
writeFileSync(join(run, 'bin/open'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
writeFileSync(join(run, 'rollout.jsonl'), '');
const state = new Database(join(codex, 'state_5.sqlite'));
state.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, approval_mode TEXT);
CREATE TABLE projects (id TEXT, name TEXT);
CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
state
  .prepare("INSERT INTO threads VALUES ('synthetic', 'Synthetic', '', '', ?, 'desktop', 0, 1, ?, 'never')")
  .run(join(run, 'workspace'), join(run, 'rollout.jsonl'));
state.close();

const traffic: unknown[] = [];
const http = createServer();
const peer = new WebSocketServer({ server: http });
peer.on('connection', (socket) =>
  socket.on('message', (bytes) => {
    const request = JSON.parse(String(bytes));
    traffic.push({ from: 'daemon', id: request.id, method: request.method });
    if (request.id === undefined) return;
    const prompt = {
      id: request.id,
      method: 'item/tool/requestUserInput',
      params: { threadId: 'synthetic', questions: [{ id: 'q', question: 'Pick one' }] },
    };
    if (request.method !== 'initialize') {
      traffic.push({ from: 'codex', id: prompt.id, method: prompt.method });
      socket.send(JSON.stringify(prompt));
    }
    const result =
      request.method === 'thread/loaded/list'
        ? { data: ['synthetic'], nextCursor: null }
        : request.method === 'thread/turns/list'
          ? { data: [{ id: 'running', status: 'inProgress' }] }
        : request.method === 'thread/queue/add'
          ? { queuedSubmission: { id: 'synthetic-queue' } }
          : {};
    traffic.push({ from: 'codex', id: request.id, result });
    socket.send(JSON.stringify({ id: request.id, result }));
  })
);
await new Promise<void>((done) =>
  http.listen(join(codex, 'app-server-control/app-server-control.sock'), done)
);

let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
const evidence: Record<string, unknown> = { traffic };
try {
  app = await createDaemonApp({
    config: {
      ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
      disableGoalProcessing: true,
      disableWorktrees: true,
    },
    verbose: false,
  });
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
  });
  hub.registerTransport(transport);
  await transport.initialize();
  const sent = await hub.request<{ ok: boolean; value?: { queuedSubmissionId?: string } }>(
    'operation.invoke',
    { name: 'work.send', input: { ref: { adapter: 'codex-desktop', id: 'synthetic' }, message: 'synthetic marker' } }
  );
  evidence.workSend = sent;
  assert.equal(sent.ok, true, `work.send failed: ${JSON.stringify(sent)}`);
  assert.equal(sent.value?.queuedSubmissionId, 'synthetic-queue');
  console.log(
    `PASS work.send queued its input while Codex prompts reused every call id. ${run}/evidence/codex-server-request-ids.json`
  );
} finally {
  writeFileSync(join(run, 'evidence/codex-server-request-ids.json'), JSON.stringify(evidence, null, 2));
  await transport?.close();
  await app?.cleanup();
  peer.close();
  http.close();
}
