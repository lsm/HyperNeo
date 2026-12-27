process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
assert(!existsSync(join(run, 'data/daemon.db')));
const home = join(run, 'home/.codex');
mkdirSync(join(home, 'ipc'), { recursive: true });
mkdirSync(join(home, 'app-server-control'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), readFileSync(join(import.meta.dir, 'gh-stub.sh')), { mode: 0o700 });
writeFileSync(join(run, 'bin/ps'), '#!/bin/sh\nprintf "%s\\n" /Applications/Codex.app/Contents/MacOS/Codex\n', { mode: 0o700 });
writeFileSync(join(run, 'bin/open'), '#!/bin/sh\nexit 97\n', { mode: 0o700 });
writeFileSync(join(run, 'bin/codex'), '#!/bin/sh\nexit 97\n', { mode: 0o700 });
const native = new Database(join(home, 'state_5.sqlite'));
native.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT);
CREATE TABLE projects (id TEXT, name TEXT);
CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
const completion = '2026-10-26T22:49:22.453Z';
const rollout = join(run, 'rollout.jsonl');
writeFileSync(rollout, JSON.stringify({ type: 'event_msg', timestamp: completion, payload: { type: 'task_complete', turn_id: 'done', last_agent_message: 'Synthetic complete' } }) + '\n');
for (const id of ['one', 'two']) native.prepare(`INSERT INTO threads VALUES (?, 'Synthetic', '', '', ?, 'desktop', 0, 1, ?)`).run(id, run, rollout);
native.close();
const sockets = new Set<Socket>();
const calls: { method: string; params: Record<string, unknown> }[] = [];
let active = 0;
let maximum = 0;
let fault = '';
let overlap = false;
let firstSteer: (() => void) | undefined;
let firstStart: (() => void) | undefined;
const observerMethods = new Set(['initialize', 'initialized', 'thread/loaded/list']);
const alternateMethods: string[] = [];
const alternate = Bun.serve({
  unix: join(home, 'app-server-control/app-server-control.sock'),
  fetch(request, server) {
    return server.upgrade(request) ? undefined : new Response('websocket only', { status: 400 });
  },
  websocket: {
    message(socket, data) {
      const { id, method } = JSON.parse(String(data)) as { id?: number; method: string };
      alternateMethods.push(method);
      if (id === undefined) return;
      const result = method === 'thread/loaded/list' ? { data: [], nextCursor: null } : {};
      const response = observerMethods.has(method)
        ? { result }
        : { error: { code: -32601, message: 'Unexpected app-server request' } };
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, ...response }));
    },
  },
});
const peer = createServer((socket) => {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
      const length = buffer.readUInt32LE(0);
      const request = JSON.parse(buffer.subarray(4, 4 + length).toString());
      buffer = buffer.subarray(4 + length);
      calls.push({ method: request.method, params: request.params });
      const reply = (result: object) => {
        if (socket.destroyed) return;
        const body = Buffer.from(JSON.stringify({ type: 'response', requestId: request.requestId, ...result }));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        socket.write(Buffer.concat([header, body]));
      };
      if (request.method === 'initialize') reply({ resultType: 'success', result: { clientId: 'fixture' } });
      else if (request.method === 'thread-owner-discovery') reply({ resultType: 'success', handledByClientId: 'fixture-owner' });
      else if (request.method === 'thread-follower-steer-turn') {
        if (fault === 'transport-timeout') continue;
        if (fault === 'lost-steer') socket.destroy();
        else if (overlap && !firstSteer) {
          firstSteer = () => reply({ resultType: 'error', error: 'NoActiveTurn' });
        } else reply({ resultType: 'error', error: fault === 'timeout' ? 'thread-follower-steer-turn-timeout' : 'NoActiveTurn' });
      } else if (request.method === 'thread-follower-start-turn') {
        if (fault === 'lost-start') { socket.destroy(); continue; }
        active++;
        maximum = Math.max(maximum, active);
        const finish = () => {
          active--;
          reply({ resultType: 'success', result: { result: { turn: { id: request.params.turnStart.clientUserMessageId ?? 'missing-id' } } } });
        };
        if (!overlap) setTimeout(finish, 80);
        else if (firstStart) {
          firstStart();
          finish();
        } else {
          firstStart = finish;
          firstSteer?.();
        }
      } else throw new Error(`Unexpected Desktop command ${request.method}`);
    }
  });
});
await new Promise<void>((done, fail) => { peer.once('error', fail); peer.listen(join(home, 'ipc/ipc.sock'), done); });
const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
const neoSession = `neo:${crypto.randomUUID()}`;
const evidence: unknown[] = [];
const reportIds = new Set<string>();
async function rpc(name: string, input: unknown) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'pipe',
  });
  const text = await new Response(child.stdout).text();
  const error = await new Response(child.stderr).text();
  assert.equal(await child.exited, 0, error);
  const reply = JSON.parse(text).reply;
  assert(!reply.error, JSON.stringify(reply));
  return reply.kind === 'completed' ? reply.value : reply;
}
try {
  await app.spaceRuntimeService.ready();
  await app.db.createSession({
    id: neoSession, title: 'Synthetic Neo', workspacePath: run,
    createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active',
    config: { model: 'synthetic', queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  new NeoRepository(app.db.getDatabase()).reserveBinding({ sessionId: neoSession, projectId: null, kind: 'neo' });
  await rpc('rpc:settings.global.update', { updates: { workerSandbox: 'off' } });
  const send = (id: string) => rpc('work.send', { ref: { adapter: 'codex-desktop', id }, message: 'Identical synthetic input', from: `session:${neoSession}` });
  for (const separate of [false, true]) {
    overlap = separate;
    maximum = 0;
    const before = calls.length;
    const threads = ['one', separate ? 'two' : 'one'];
    const results = await Promise.all(threads.map(send));
    assert.equal(maximum, separate ? 2 : 1);
    const batch = calls.slice(before);
    const inputs = batch
      .filter((c) => c.method === 'thread-follower-steer-turn')
      .map(({ params }) => ({ thread: params.conversationId, id: params.clientUserMessageId }));
    const starts = batch
      .filter((c) => c.method === 'thread-follower-start-turn')
      .map(({ params }) => {
        const turn = params.turnStart as { clientUserMessageId: string; request: { threadId: string } };
        assert.equal(turn.request.threadId, params.conversationId);
        return { thread: params.conversationId, id: turn.clientUserMessageId };
      });
    assert.equal(inputs.length, threads.length);
    assert.equal(starts.length, threads.length);
    for (const thread of new Set(threads)) {
      assert.deepEqual(
        starts.filter((entry) => entry.thread === thread),
        inputs.filter((entry) => entry.thread === thread)
      );
    }
    const threadByStart = new Map(starts.map(({ id, thread }) => [id, thread]));
    assert.equal(threadByStart.size, 2);
    assert(results.every((r) => r.ok && r.value.delivered));
    const delivered = results.map((r) => r.value.startedTurnId);
    assert.deepEqual(new Set(delivered), new Set(threadByStart.keys()));
    assert.deepEqual(delivered.map((id) => threadByStart.get(id)), threads);
    evidence.push({ separate, maximum, inputs, starts, results });
  }
  overlap = false;
  for (const scenario of ['timeout', 'lost-steer', 'lost-start', 'default-neo', 'transport-timeout']) {
    fault = scenario === 'default-neo' ? 'timeout' : scenario;
    const before = calls.length;
    const result = scenario === 'default-neo'
      ? await rpc('work.send', { ref: { adapter: 'codex-desktop', id: 'one' }, message: 'Unattributed user input' })
      : await send('one');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'not_delivered');
    assert.equal(result.notSent, undefined);
    assert.equal(typeof result.uncertainDesktopInputId, 'string');
    assert(!result.detail.includes('could not be persisted'), result.detail);
    assert.equal(calls.slice(before).filter((c) => c.method === 'thread-follower-steer-turn').length, 1);
    assert.equal(calls.slice(before).filter((c) => c.method === 'thread-follower-start-turn').length, fault === 'lost-start' ? 1 : 0);
    const replay = await rpc('message.send', {
      to: neoSession, kind: 'blocked',
      text: `Codex Desktop handoff uncertain for one. ${result.detail} Last confirmed engine completion: ${completion}. Inspect work.status and the Desktop queue; do not automatically replay or start another writer. Engine completion does not prove this input was consumed.`,
      idempotencyKey: `desktop-send-uncertain:${result.uncertainDesktopInputId}`,
      from: 'session:codex-desktop:one',
    });
    assert.equal(replay.kind, 'accepted');
    reportIds.add(replay.messageId);
    evidence.push({ scenario, fault, result, deduplicatedReport: replay });
  }
  assert(alternateMethods.includes('thread/loaded/list'), JSON.stringify(alternateMethods));
  const unexpectedMethods = alternateMethods.filter((method) => !observerMethods.has(method));
  assert.deepEqual(unexpectedMethods, [], 'The app-server may only receive observer traffic during Desktop-owned sends.');
  const raw = app.db.getDatabase();
  const reports = raw.prepare("SELECT payload FROM job_queue WHERE queue='mailbox' AND payload LIKE '%Codex Desktop handoff uncertain%'").all() as { payload: string }[];
  assert.equal(reports.length, 5, JSON.stringify(reports));
  const payloads = reports.map((row) => JSON.parse(row.payload));
  const kindByMessage = raw.prepare(
    'SELECT report_kind AS kind FROM neo_session_messages WHERE message_id = ? AND to_session = ?'
  );
  assert.equal(reportIds.size, payloads.length);
  const storedKinds = [...reportIds].map((id) => kindByMessage.get(id, neoSession));
  assert.deepEqual(storedKinds, payloads.map(() => ({ kind: 'blocked' })));
  for (const payload of payloads) {
    assert.equal(payload.to.sessionId, neoSession);
    assert(JSON.stringify(payload).includes(completion));
    assert(JSON.stringify(payload).includes('do not automatically replay'));
  }
  assert.equal(new Set(payloads.map((p) => p.messageUuid)).size, 5);
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ evidence, calls, payloads, storedKinds, alternateMethods, nativeAcceptance: 'not attempted; separately human-operated' }, null, 2));
  console.log(`PASS: same-thread peak 1, separate-thread peak 2, ${payloads.length} uncertainty reports, ${alternateMethods.length} observer messages, ${unexpectedMethods.length} alternate writer requests.`);
} finally {
  await app.cleanup();
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((done) => peer.close(() => done()));
  alternate.stop(true);
}
