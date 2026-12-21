import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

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
writeFileSync(
  join(run, 'rollout.jsonl'),
  `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } })}\n`
);
const state = new Database(join(codex, 'state_5.sqlite'));
state.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, approval_mode TEXT);
CREATE TABLE projects (id TEXT, name TEXT);
CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
state
  .prepare("INSERT INTO threads VALUES ('synthetic', 'Synthetic', '', '', ?, 'desktop', 0, 1, ?, 'never')")
  .run(join(run, 'workspace'), join(run, 'rollout.jsonl'));
state
  .prepare("INSERT INTO threads VALUES ('healthy', 'Healthy', '', '', ?, 'desktop', 0, 1, ?, 'never')")
  .run(join(run, 'workspace'), join(run, 'rollout.jsonl'));
state.close();

type Status = { type: string; activeFlags?: string[] };
const status: Status = { type: 'active', activeFlags: [] };
const turn = { id: 'turn-1', status: 'inProgress' };
const resumes: number[] = [];
const traffic: { connection: number; from: string; method?: string; params?: unknown }[] = [];
const sockets: WebSocket[] = [];
const http = createServer();
const peer = new WebSocketServer({ server: http });
peer.on('connection', (socket) => {
  const connection = sockets.push(socket);
  socket.on('message', (bytes) => {
    const request = JSON.parse(String(bytes));
    traffic.push({ connection, from: 'daemon', method: request.method, params: request.params });
    if (request.id === undefined) return;
    if (request.method === 'thread/resume' && request.params.threadId === 'synthetic') {
      resumes.push(Date.now());
      if (resumes.length === 4) {
        writeFileSync(
          join(run, 'rollout.jsonl'),
          `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } })}\n`
        );
      }
      setTimeout(() => socket.close(), 50);
      return;
    }
    const result =
      request.method === 'thread/loaded/list'
        ? { data: ['healthy', 'synthetic'], nextCursor: null }
        : request.method === 'thread/resume'
          ? { thread: { id: 'synthetic', status, turns: [turn] } }
          : request.method === 'thread/unsubscribe'
            ? { status: 'unsubscribed' }
            : {};
    socket.send(JSON.stringify({ id: request.id, result }));
  });
});
await new Promise<void>((done) =>
  http.listen(join(codex, 'app-server-control/app-server-control.sock'), done)
);

const count = (method: string) => traffic.filter((entry) => entry.method === method).length;
async function until(what: string, check: () => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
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
  await app.jobProcessor.stop();
  await until('four unanswered resume attempts', () => resumes.length === 4, 25_000);
  const gaps = resumes.slice(1).map((at, i) => at - resumes[i]);
  for (const [i, gap] of gaps.entries()) {
    assert(gap >= 1_000 * 2 ** i - 100, `reconnect ${i + 1} waited only ${gap}ms`);
  }
  evidence.reconnectGapsMs = gaps;
  await until('loaded list after completion', () => count('thread/loaded/list') === 5, 12_000);
  await new Promise((done) => setTimeout(done, 2_000));
  assert.equal(resumes.length, 4, 'finished rollout must not be resumed');
  evidence.resumeCount = resumes.length;
  evidence.healthyResumeCount = count('thread/resume') - resumes.length;
  assert.equal(evidence.healthyResumeCount, 4);
  evidence.loadedListCount = count('thread/loaded/list');

  await app.cleanup();
  app = undefined;
  const before = sockets.length;
  await new Promise((done) => setTimeout(done, 2_500));
  assert.equal(sockets.length, before, 'no reconnect after daemon cleanup');
  console.log(
    `PASS reconnect gaps=${JSON.stringify(gaps)} resumes=${resumes.length} loadedLists=${count('thread/loaded/list')}`
  );
} finally {
  writeFileSync(join(run, 'evidence/codex-unanswered-reconnect.json'), JSON.stringify(evidence, null, 2));
  await app?.cleanup();
  peer.close();
  http.close();
}
