import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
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
writeFileSync(
  join(run, 'rollout.jsonl'),
  `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } })}\n`
);
const THREAD_TIME = 1_000;
const startedAt = Date.now();
const state = new Database(join(codex, 'state_5.sqlite'));
state.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, approval_mode TEXT);
CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);`);
state
  .prepare("INSERT INTO threads VALUES ('synthetic', 'Synthetic', '', '', ?, 'desktop', 0, ?, ?, 'never')")
  .run(join(run, 'workspace'), THREAD_TIME, join(run, 'rollout.jsonl'));
state.close();

type Status = { type: string; activeFlags?: string[] };
let status: Status = { type: 'active', activeFlags: ['waitingOnUserInput'] };
let turn = { id: 'turn-1', status: 'inProgress' };
let holdResume = true;
const held: (() => void)[] = [];
const traffic: { from: string; method?: string; params?: unknown }[] = [];
const sockets: WebSocket[] = [];
const http = createServer();
const peer = new WebSocketServer({ server: http });
peer.on('connection', (socket) => {
  sockets.push(socket);
  socket.on('message', (bytes) => {
    const request = JSON.parse(String(bytes));
    traffic.push({ from: 'daemon', method: request.method, params: request.params });
    if (request.id === undefined) return;
    const answer = () => {
      const result =
        request.method === 'thread/loaded/list'
          ? { data: ['synthetic'], nextCursor: null }
          : request.method === 'thread/resume'
            ? { thread: { id: 'synthetic', status, turns: [turn] } }
            : request.method === 'thread/unsubscribe'
              ? { status: 'unsubscribed' }
              : {};
      socket.send(JSON.stringify({ id: request.id, result }));
    };
    if (request.method === 'thread/resume' && holdResume) held.push(answer);
    else answer();
  });
});
await new Promise<void>((done) =>
  http.listen(join(codex, 'app-server-control/app-server-control.sock'), done)
);

async function until<T>(what: string, read: () => Promise<T>, ok: (value: T) => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}
const edge = (next: Status) => {
  status = next;
  traffic.push({ from: 'codex', method: 'thread/status/changed', params: next });
  sockets.at(-1)!.send(
    JSON.stringify({ method: 'thread/status/changed', params: { threadId: 'synthetic', status: next } })
  );
};

const ask = (id: number, command: string) =>
  sockets.at(-1)!.send(JSON.stringify({
    id,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'synthetic', turnId: turn.id, command },
  }));
const resolvePrompt = (requestId: number) =>
  sockets.at(-1)!.send(JSON.stringify({
    method: 'serverRequest/resolved',
    params: { threadId: 'synthetic', requestId },
  }));

let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
const reads: { step: string; status?: unknown; find?: unknown }[] = [];
try {
  app = await createDaemonApp({
    config: {
      ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
      disableGoalProcessing: true,
      disableWorktrees: true,
    },
    verbose: false,
  });
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const socket = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (url) => createLocalSocket(url),
  });
  hub.registerTransport(socket);
  await socket.connect();
  type Question = { id: string; at: number; wait: number; text: string; actions: string[]; answerInApp: true };
  type Detail = { ok: boolean; reason?: string; value?: { status: string; waitingFor?: string; turnQuestion?: Question } };
  type Place = { work: { ref: { id: string }; status: string; lastActivityAt: number }[] };
  type Groups = { places?: Place[]; value?: { places: Place[] } };
  const ref = { adapter: 'codex-desktop', id: 'synthetic' };
  const read = (step: string) => async () => {
    const detail = await hub.request<Detail>('operation.invoke', { name: 'work.status', input: { ref } });
    const groups = await hub.request<Groups>('operation.invoke', {
      name: 'work.find',
      input: { adapters: ['codex-desktop'], includeClosed: true, localOnly: true },
    });
    const row = (groups.value?.places ?? groups.places ?? []).flatMap((group) => group.work).find((work) => work.ref.id === 'synthetic');
    const entry = { step, status: detail, find: row ?? groups };
    reads.push(entry);
    return { detail, row };
  };
  const statusOf = ({ detail }: { detail: Detail }) =>
    detail.ok ? detail.value?.status : detail.reason;

  await until('a held connect-time resume', async () => held.length, (count) => count > 0);
  const unconfirmed = await read('resume held')();
  assert.equal(statusOf(unconfirmed), 'busy', 'an open turn with no settled live fact refuses busy');
  assert.equal(unconfirmed.detail.value?.turnQuestion, undefined);
  assert.equal(unconfirmed.row?.status, 'running', 'the listing reads running while reconciliation is pending');

  holdResume = false;
  for (const answer of held.splice(0)) answer();
  const waiting = await until('a settled wait', read('wait settled'), (value) => statusOf(value) === 'needs_you');
  assert.equal(waiting.row?.status, 'needs_you');
  assert(waiting.row!.lastActivityAt > THREAD_TIME, 'a changed listing moves lastActivityAt');
  assert.equal(waiting.detail.value?.waitingFor, 'Codex is waiting for you in the app.');
  const initial = waiting.detail.value?.turnQuestion;
  assert.deepEqual(initial, {
    id: 'codex-wait:turn-1',
    at: initial?.at,
    wait: 0,
    text: 'Codex is waiting for you in the app.',
    actions: [],
    answerInApp: true,
  });
  assert(initial && initial.at >= startedAt && initial.at <= Date.now(), 'at is daemon milliseconds');

  const command = `bun test ${'x'.repeat(300)}`;
  ask(9001, command);
  const prompted = await until(
    'the recorded prompt',
    read('prompt recorded'),
    (value) => value.detail.value?.waitingFor !== 'Codex is waiting for you in the app.'
  );
  assert.equal(prompted.detail.value?.waitingFor, `Approve command: ${command}`.slice(0, 200));
  assert.deepEqual(prompted.detail.value?.turnQuestion, initial);

  const connections = sockets.length;
  sockets.at(-1)!.terminate();
  await until('a new connection', async () => sockets.length, (count) => count > connections);
  await until('the reconnect settled', read('reconnect'), (value) => statusOf(value) === 'needs_you');
  ask(9002, 'interleaved');
  resolvePrompt(9002);
  ask(9001, command);
  const replayed = await until(
    'the original prompt is replayed',
    read('prompt replayed'),
    (value) => value.detail.value?.waitingFor === prompted.detail.value?.waitingFor
  );
  assert.deepEqual(replayed.detail.value?.turnQuestion, initial);

  ask(9003, 'overlap');
  resolvePrompt(9001);
  const overlap = await until(
    'the overlapping prompt',
    read('overlapping prompt'),
    (value) => value.detail.value?.waitingFor === 'Approve command: overlap'
  );
  assert.deepEqual(overlap.detail.value?.turnQuestion, initial);
  resolvePrompt(9003);
  ask(9004, 'next');
  resolvePrompt(9004);
  ask(9005, 'latest');
  const latest = await until(
    'the latest prompt without a status edge',
    read('latest boundary'),
    (value) => value.detail.value?.waitingFor === 'Approve command: latest'
  );
  const latestQuestion = latest.detail.value?.turnQuestion;
  assert.equal(latestQuestion?.id, initial.id);
  assert(latestQuestion && latestQuestion.wait > initial.wait);
  assert(latest.row!.lastActivityAt > overlap.row!.lastActivityAt);

  const drained = () => until(
    'the observed prompt resolves while Codex still waits',
    read('prompt drained'),
    (value) => value.detail.value?.waitingFor === initial.text
  );
  resolvePrompt(9005);
  await drained();
  holdResume = true;
  edge({ type: 'active', activeFlags: ['waitingOnApproval'] });
  await until('a held reattach', async () => held.length, (count) => count > 0);
  assert.equal(statusOf(await read('reattach held')()), 'busy');
  holdResume = false;
  for (const answer of held.splice(0)) answer();
  await until('the reattach settled', read('reattached waiting'), (value) => statusOf(value) === 'needs_you');
  ask(9006, 'first in new attachment');
  const reattached = await until(
    'the first prompt in the new attachment',
    read('prompt after reattach'),
    (value) => value.detail.value?.waitingFor === 'Approve command: first in new attachment'
  );
  assert.deepEqual(reattached.detail.value?.turnQuestion, latestQuestion);

  resolvePrompt(9006);
  await drained();
  const nextConnection = sockets.length;
  sockets.at(-1)!.terminate();
  await until('a second reconnect', async () => sockets.length, (count) => count > nextConnection);
  const retained = await until('the second reconnect settled', read('retained stamp'), (value) => statusOf(value) === 'needs_you');
  assert.deepEqual(retained.detail.value?.turnQuestion, latestQuestion);
  ask(9007, 'first after reconnect');
  const reconnected = await until(
    'the first prompt after reconnect',
    read('prompt after reconnect'),
    (value) => value.detail.value?.waitingFor === 'Approve command: first after reconnect'
  );
  assert.deepEqual(reconnected.detail.value?.turnQuestion, latestQuestion);

  edge({ type: 'active', activeFlags: [] });
  const cleared = await until('a settled running turn', read('wait cleared'), (value) => statusOf(value) === 'running');
  assert.equal(cleared.detail.value?.turnQuestion, undefined);
  edge({ type: 'active', activeFlags: ['waitingOnUserInput'] });
  const nextWait = await until('another settled wait', read('wait after running'), (value) => statusOf(value) === 'needs_you');
  assert.equal(nextWait.detail.value?.turnQuestion?.id, initial.id);
  assert(nextWait.detail.value!.turnQuestion!.wait > latestQuestion.wait);

  edge({ type: 'active', activeFlags: [] });
  await until('running before the socket drops', read('running before drop'), (value) => statusOf(value) === 'running');
  const connectionsBeforeDrop = sockets.length;
  sockets.at(-1)!.terminate();
  status = { type: 'active', activeFlags: ['waitingOnUserInput'] };
  await until('a reconnect after a settled clear', async () => sockets.length, (count) => count > connectionsBeforeDrop);
  const waitAfterDrop = await until(
    'a settled wait after the socket drops',
    read('wait after drop'),
    (value) => statusOf(value) === 'needs_you'
  );
  const questionAfterDrop = waitAfterDrop.detail.value?.turnQuestion;
  assert.equal(questionAfterDrop?.id, initial.id);
  assert(
    questionAfterDrop && questionAfterDrop.wait > nextWait.detail.value!.turnQuestion!.wait,
    'a settled running read followed by a settled wait advances even across a reconnect'
  );

  turn = { id: 'turn-1', status: 'completed' };
  edge({ type: 'idle' });
  const done = await until('turn evidence reads done', read('turn completed'), (value) => statusOf(value) === 'done');
  assert.equal(done.detail.value?.turnQuestion, undefined);

  await socket.close();
  console.log(
    `PASS work.status retained wait across replay, overlap and unwitnessed gaps, and advanced it after a settled clear even across a reconnect. work.find advanced lastActivityAt on the boundary. ${reads.length} RPC read pairs.`
  );
} finally {
  writeFileSync(join(run, 'evidence/codex-work-status.json'), JSON.stringify({ reads, traffic }, null, 2));
  await app?.cleanup();
  peer.close();
  http.close();
}
