process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { decideNeoTodoNudge } from '../../../packages/daemon/src/lib/neo/nudge.ts';
import { CodingTodoPrRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/todo-prs.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const [mode, directory] = process.argv.slice(2);
assert(['before', 'verify'].includes(mode));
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
  const root = 'neo:10000000-0000-4000-8000-000000008807';
  const worker = '10000000-0000-4000-8000-000000008807';
  const since = Date.now() - 61 * 60_000;
  for (const id of [root, worker]) await app.db.createSession({ id, title: 'Synthetic nudge', workspacePath: join(run, 'workspace'), createdAt: new Date(since).toISOString(), lastActiveAt: new Date(since).toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  const db = app.db.getDatabase();
  await waitForSdkBodyCopy(db);
  const prepare = db.prepare.bind(db);
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const todos = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const id = 'nudge-todo';
  const pr = { url: 'https://github.com/example/synthetic/pull/1', state: 'OPEN' as const, checks: 'passing' as const, review: 'none' as const };
  const ref = { adapter: 'hyperneo', id: worker };
  const seedTodo = (todoId: string) => {
    const askId = `${todoId}-ask`;
    todos.openMatter({ id: askId, projectId: null, sessionId: root, originMessageId: null, title: 'Synthetic nudge card', request: 'Observe idle follow-through', createdAt: since });
    const check = todoId === id ? { pack: 'coding', kind: 'pr_approved', params: { url: pr.url } } : null;
    const todo = todos.addTodo(todoId, askId, { title: 'Worker needs the human', doneWhen: 'Observed', check, instruction: 'Continue synthetic work.', named: null }, since);
    sessions.create(todoId, { verb: 'adopt', ref });
    sessions.recordRef(todoId, ref, since);
    todos.updateTodo(todo, { state: 'doing', startedAt: since }, since);
  };
  seedTodo(id);
  const prs = new CodingTodoPrRepository(db);
  const history = Array.from({ length: 20000 }, (_, i) => ({
    ...pr, url: 'https://github.com/example/synthetic/pull/' + (i + 2), state: 'CLOSED' as const,
  }));
  prs.record(id, history.map(entry => ({ ...entry, state: 'OPEN' as const })), 1);
  let ledgerGets = 0;
  db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    if (sql.includes('FROM pack_coding_pr_ledger WHERE repo = ? AND number = ?')) {
      const get = statement.get.bind(statement);
      statement.get = (...args) => { ledgerGets++; return get(...args); };
    }
    return statement;
  }) as typeof db.prepare;
  const parkedAt = performance.now();
  assert.deepEqual([...(await prs.readParked([id, 'missing']))], [id]);
  const parkedMs = performance.now() - parkedAt;
  assert.deepEqual([...prs.parked([id])], [id]);
  console.log(JSON.stringify({ parkedMs, ledgerGets }));
  assert.equal(ledgerGets, 0);
  prs.record(id, history, 2);
  assert.equal((await prs.readParked([id])).size, 0);
  prs.record(id, [...history, pr], 3);
  assert.deepEqual(prs.openLedger([id]).map(entry => entry.url), [pr.url]);
  db.prepare = prepare;
  assert.equal((await prs.readParked([id])).has(id), true);
  const ledgerAt = performance.now();
  assert.deepEqual((await prs.readOpenLedger([id])).map(entry => entry.url), [pr.url]);
  console.log(JSON.stringify({ ledgerMs: performance.now() - ledgerAt, ledgerGets }));
  assert.equal(ledgerGets, 1);
  const hookLines = readFileSync(new URL('../../../packages/daemon/src/lib/neo/packs/coding/todo-prs.ts', import.meta.url), 'utf8').split('\n').flatMap((line, index) => /^\s+(waiting|parked): \(todos\) =>/.test(line) ? [index + 1] : []);
  assert(hookLines.length > 0);
  const otherCachedPrQueries: string[] = [];
  const mainQueries: string[] = [];
  db.prepare = ((sql: string) => {
    if (recording && sql.includes('SELECT todo_id AS todoId, prs_json AS prs FROM pack_coding_todo_prs')) {
      const stack = new Error().stack ?? '';
      const target = hookLines.some((line) => stack.includes(`todo-prs.ts:${line}:`)) ? mainQueries : otherCachedPrQueries;
      target.push(sql);
    }
    return prepare(sql);
  }) as typeof db.prepare;
  const readerCalls: { method: string; roundTripMs: number; failed: boolean }[] = [];
  let claims = 0;
  const call = app.db.gateway.call.bind(app.db.gateway);
  app.db.gateway.call = (async (op, method, ...args) => {
    if (op.name === 'neo.todoSessionWrites' && method === 'claimNudge') claims++;
    if (op.name !== 'coding.todoPrReads' || (method !== 'waiting' && method !== 'parked')) return call(op, method, ...args);
    const start = performance.now();
    try { const result = await call(op, method, ...args); readerCalls.push({ method, roundTripMs: performance.now() - start, failed: false }); return result; }
    catch (error) { readerCalls.push({ method, roundTripMs: performance.now() - start, failed: true }); throw error; }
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
  report.open = await refresh();
  report.openTodo = await shown();
  assert.deepEqual(report.openTodo, { state: 'doing', blockedBy: null });
  assert.equal(claims, 0, 'an open PR suppresses nudge claims');
  prs.record(id, [{ ...pr, state: 'CLOSED' }], 4);
  report.closed = await refresh();
  report.closedTodo = await shown();
  assert.deepEqual(report.closedTodo, { state: 'blocked', blockedBy: 'stalled' });
  assert.equal(claims, 1, 'a closed PR permits one stall claim');
  report.repeated = await refresh();
  assert.equal(claims, 1, 'repeated refresh stays quiet');
  report.mainWaitingQueries = [...mainQueries];
  report.otherCachedPrQueries = otherCachedPrQueries.length;
  if (mode === 'before') assert(mainQueries.length > 0, 'baseline waiting hook still reads on main');
  else {
    assert(readerCalls.filter(({ method, failed }) => method === 'parked' && !failed).length >= 2);
    assert.equal(mainQueries.length, 0, 'waiting and parked hook reads leave main');
  }
  const reminderId = 'reminder-todo';
  seedTodo(reminderId);
  const facts = await sessions.read('nudgeFacts', reminderId);
  assert(facts);
  const decision = decideNeoTodoNudge(facts, { status: 'done', lastActivityAt: since }, since + 21 * 60_000, false);
  assert.equal(decision?.plan?.kind, 'remind');
  assert(decision);
  maxLagMs = 0;
  lock = spawn('/usr/bin/python3', ['-c', "import sqlite3,sys,time\ndb=sqlite3.connect(sys.argv[1]); db.execute('BEGIN IMMEDIATE'); print('locked',flush=True); time.sleep(1.2); db.rollback(); db.close()", join(run, 'data/daemon.db')], { stdio: ['ignore', 'pipe', 'pipe'] });
  const released = new Promise<void>((done, fail) => { lock!.once('error', fail); lock!.once('exit', (code) => code === 0 ? done() : fail(new Error('synthetic lock holder failed'))); });
  await new Promise<void>((done) => lock!.stdout!.once('data', (data) => { assert(String(data).includes('locked')); done(); }));
  const start = performance.now();
  recording = true;
  const readStart = performance.now();
  const waiting = mode === 'before' ? prs.prs(id).some((entry) => entry.state === 'OPEN') : (await prs.readWaiting([id])).has(id);
  report.readUnderWriterLock = { waiting, readMs: performance.now() - readStart };
  assert.equal(waiting, false);
  assert((report.readUnderWriterLock as { readMs: number }).readMs < 250);
  const write = sessions.write('claimNudge', facts, decision.next);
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
  assert(healthMs < 250, 'the existing admission worker keeps health responsive');
  assert(maxLagMs < 1000);
  report.readerCalls = readerCalls;
  report.verified = true;
  console.log(JSON.stringify(report));
} finally {
  clearInterval(timer);
  lock?.kill();
  socket.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/todo-waiting-reader.json'), JSON.stringify(report, null, 2));
}
