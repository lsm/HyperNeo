process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { decideNeoTodoNudge } from '../../../packages/daemon/src/lib/neo/nudge.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const [mode, directory] = process.argv.slice(2);
assert.equal(mode, 'verify');
const run = resolve(directory);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const dir of ['evidence', 'workspace', 'bin']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
const report: Record<string, unknown> = { mode, port: app.server.port };
const socket = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, {
  headers: { authorization: `Bearer ${await readLocalCredential()}` },
} as unknown as string[]);
const connected = new Promise<void>((done, fail) => { socket.onopen = () => done(); socket.onerror = () => fail(new Error('RPC connect failed')); });
let recording = false;
let lock: ReturnType<typeof spawn> | undefined;
let previous = performance.now(), maxLagMs = 0;
const timer = setInterval(() => { const now = performance.now(); if (recording) maxLagMs = Math.max(maxLagMs, now - previous - 10); previous = now; }, 10);
try {
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await connected;
  const rpc = (method: string, data: unknown) => new Promise<unknown>((done, fail) => {
    const id = crypto.randomUUID();
    const timeout = setTimeout(() => fail(new Error(`${method} timed out`)), 10000);
    socket.onmessage = (event) => { const reply = JSON.parse(String(event.data)); if (reply.id !== id && reply.requestId !== id) return; clearTimeout(timeout); if (reply.error) fail(new Error(JSON.stringify(reply.error))); else done(reply.data); };
    socket.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method, data, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  const root = 'neo:10000000-0000-4000-8000-000000008800';
  const worker = '10000000-0000-4000-8000-000000008800';
  const since = Date.now() - 61 * 60_000;
  for (const id of [root, worker]) await app.db.createSession({ id, title: 'Synthetic nudge', workspacePath: join(run, 'workspace'), createdAt: new Date(since).toISOString(), lastActiveAt: new Date(since).toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  const db = app.db.getDatabase();
  await waitForSdkBodyCopy(db);
  const prepare = db.prepare.bind(db);
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const todos = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const id = 'nudge-todo';
  todos.openMatter({ id: 'nudge-ask', projectId: null, sessionId: root, originMessageId: null, title: 'Synthetic nudge card', request: 'Admit one idle reminder', createdAt: 1 });
  todos.addTodo(id, 'nudge-ask', { title: 'Worker needs the human', doneWhen: 'Observed', check: null, instruction: 'Continue synthetic work.', named: null }, 1);
  prepare("UPDATE neo_todos SET state='doing', started_at=? WHERE id=?").run(since, id);
  sessions.create(id, { verb: 'adopt', ref: { adapter: 'hyperneo', id: worker } });
  sessions.recordRef(id, { adapter: 'hyperneo', id: worker }, since);
  const prior = { since, nudges: 0, live: 'done' };
  sessions.recordNudge(id, prior);
  const mainQueries: string[] = [];
  db.prepare = ((sql: string) => {
    if (recording && /pack_facts/i.test(sql)) {
      const stack = new Error().stack ?? '';
      if (/nudgeFacts|claimNudge|noteWorkerStatus/.test(stack)) mainQueries.push(sql);
    }
    return prepare(sql);
  }) as typeof db.prepare;
  const claimCalls: { roundTripMs: number; failed: boolean }[] = [];
  const call = app.db.gateway.call.bind(app.db.gateway);
  app.db.gateway.call = (async (op, method, ...args) => {
    if (op.name !== 'neo.todoSessionWrites' || method !== 'claimNudge') return call(op, method, ...args);
    const start = performance.now();
    try { const result = await call(op, method, ...args); claimCalls.push({ roundTripMs: performance.now() - start, failed: false }); return result; }
    catch (error) { claimCalls.push({ roundTripMs: performance.now() - start, failed: true }); throw error; }
  }) as typeof app.db.gateway.call;
  const shown = async () => {
    const snapshot = await rpc('operation.invoke', { name: 'neo.snapshot', input: {} });
    const todo = (snapshot as { todoAsks: { todos: { id: string; state: string; blockedBy: string | null }[] }[] }).todoAsks.flatMap((entry) => entry.todos).find((todo) => todo.id === id);
    return { state: todo?.state, blockedBy: todo?.blockedBy };
  };
  const refresh = async () => {
    prepare("UPDATE job_queue SET run_at=0 WHERE queue='neo.work.driver.refresh' AND status='pending'").run();
    const job = prepare("SELECT id FROM job_queue WHERE queue='neo.work.driver.refresh' AND status='pending' LIMIT 1").get() as { id: string } | null;
    assert(job, 'scheduled refresh exists');
    const start = performance.now();
    recording = true;
    await app.jobProcessor.tick();
    const healthStart = performance.now();
    await rpc('system.health', {});
    const healthMs = performance.now() - healthStart;
    const deadline = Date.now() + 15000;
    while (true) {
      const row = prepare('SELECT status,error FROM job_queue WHERE id=?').get(job.id) as { status: string; error: string | null };
      if (row.status === 'completed') break;
      assert(!['failed', 'dead'].includes(row.status), row.error ?? row.status);
      assert(Date.now() < deadline, 'scheduled refresh completed');
      await new Promise((done) => setTimeout(done, 10));
    }
    recording = false;
    return { jobMs: performance.now() - start, healthMs };
  };
  db.exec("CREATE TRIGGER reject_nudge BEFORE INSERT ON pack_facts WHEN NEW.pack='core' AND NEW.key='nudge' BEGIN SELECT RAISE(ABORT, 'synthetic reminder refusal'); END");
  report.refused = await refresh();
  report.afterRefusal = { incident: sessions.readNudge(id), todo: await shown() };
  assert(claimCalls.some(({ failed }) => failed), 'the trigger refused the claim write');
  assert.deepEqual(report.afterRefusal, { incident: prior, todo: { state: 'doing', blockedBy: null } }, 'no effect before admission commits');
  db.exec('DROP TRIGGER reject_nudge');
  mainQueries.length = 0;
  report.success = await refresh();
  report.afterSuccess = await shown();
  assert.deepEqual(report.afterSuccess, { state: 'blocked', blockedBy: 'stalled' });
  const claimsAfterStall = claimCalls.length;
  report.repeated = await refresh();
  assert.equal(claimCalls.length, claimsAfterStall, 'repeated refresh does not reclaim a stall');
  report.mainQueries = [...mainQueries];
  assert.equal(mainQueries.length, 0, 'reminder bookkeeping leaves main');
  const reminderId = 'reminder-todo';
  todos.openMatter({ id: 'reminder-ask', projectId: null, sessionId: root, originMessageId: null, title: 'Synthetic reminder', request: 'Reserve the reminder once', createdAt: since });
  const reminder = todos.addTodo(reminderId, 'reminder-ask', { title: 'Reminder claim', doneWhen: 'Observed', check: null, instruction: null, named: null }, since);
  const ref = { adapter: 'hyperneo', id: worker };
  sessions.create(reminderId, { verb: 'adopt', ref });
  sessions.recordRef(reminderId, ref, since);
  todos.updateTodo(reminder, { state: 'doing', startedAt: since }, since);
  const prepareClaim = async () => {
    const facts = await sessions.read('nudgeFacts', reminderId);
    assert(facts);
    const decision = decideNeoTodoNudge(facts, { status: 'done', lastActivityAt: since }, since + 21 * 60_000, true);
    assert(decision?.plan);
    const { incident, plan, next } = decision;
    return { incident, plan, commit: () => sessions.write('claimNudge', facts, next) };
  };
  const claim = await prepareClaim();
  const claims = await Promise.all([claim.commit(), claim.commit()]);
  report.concurrentWinners = claims.filter(Boolean).length;
  assert.equal(report.concurrentWinners, 1);
  const newer = { since: Date.now(), nudges: 0 };
  sessions.recordNudge(reminderId, newer);
  await sessions.write('finishNudge', reminderId, claim.incident.since, claim.plan.nudges, 3);
  assert.deepEqual(sessions.readNudge(reminderId), newer, 'late completion preserves newer activity');
  sessions.recordNudge(reminderId, { since, nudges: 0 });
  const contentionClaim = await prepareClaim();
  maxLagMs = 0;
  lock = spawn('/usr/bin/python3', ['-c', "import sqlite3,sys,time\ndb=sqlite3.connect(sys.argv[1]); db.execute('BEGIN IMMEDIATE'); print('locked',flush=True); time.sleep(1.2); db.rollback(); db.close()", join(run, 'data/daemon.db')], { stdio: ['ignore', 'pipe', 'pipe'] });
  const released = new Promise<void>((done, fail) => { lock!.once('error', fail); lock!.once('exit', (code) => code === 0 ? done() : fail(new Error('synthetic lock holder failed'))); });
  await new Promise<void>((done) => lock!.stdout!.once('data', (data) => { assert(String(data).includes('locked')); done(); }));
  const start = performance.now();
  recording = true;
  const write = contentionClaim.commit();
  const healthStart = performance.now();
  await rpc('system.health', {});
  const healthMs = performance.now() - healthStart;
  assert(await write);
  const writeMs = performance.now() - start;
  await released;
  lock = undefined;
  await new Promise((done) => setTimeout(done, 20));
  recording = false;
  report.contention = { writeMs, healthMs, maxLagMs, affectedWriteUnder250ms: writeMs < 250 };
  assert(writeMs > 1000, 'the affected write still waits for the held lock');
  assert.equal(sessions.readNudge(reminderId)?.nudges, 1);
  assert(healthMs < 250, 'worker wait leaves health responsive');
  assert(maxLagMs < 1000);
  report.claimCalls = claimCalls;
  report.verified = true;
  console.log(JSON.stringify(report));
} finally {
  clearInterval(timer);
  lock?.kill();
  socket.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/todo-nudge-writer.json'), JSON.stringify(report, null, 2));
}
