// The five-minute Neo pack sweep catches up worker turns without blocking the daemon.
// Run through proof-run.sh; it seeds a fresh synthetic DB and never opens a real one.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { neoFolder } from '../../../packages/daemon/src/lib/neo/folder.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { WorkTurnRepository } from '../../../packages/daemon/src/storage/repositories/work-turn-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const dir of ['workspace', 'evidence']) mkdirSync(join(run, dir), { recursive: true });

const root = 'neo:10000000-0000-4000-8000-000000012901';
const worker = '10000000-0000-4000-8000-000000012902';
const ref = { adapter: 'hyperneo', id: worker };
const at = Date.now() - 60_000;
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const evidence: Record<string, unknown> = {};
const mainReads = { candidates: 0, cursor: 0 };
let maxLagMs = 0;
try {
  const db = app.db.getDatabase();
  const session = (id: string, title: string, workspacePath: string) =>
    app.db.createSession({
      id,
      title,
      workspacePath,
      createdAt: new Date(at).toISOString(),
      lastActiveAt: new Date(at).toISOString(),
      status: 'active',
      config: { queryMode: 'manual' },
      metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
    });
  await session(root, 'Synthetic Neo', neoFolder());
  await session(worker, 'Synthetic worker', join(run, 'workspace'));
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const message = db.prepare(`INSERT INTO sdk_messages (id, session_id, message_type, message_subtype,
    sdk_message, timestamp, sdk_uuid, consumed_seq, is_terminal, send_status, first_block_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 'consumed', ?)`);
  message.run('row-1', worker, 'user', null, JSON.stringify({ type: 'user', uuid: 'in-1', message: { content: 'Do it' } }),
    new Date(at + 1000).toISOString(), 'in-1', 0, 'text');
  message.run('row-2', worker, 'result', 'success', JSON.stringify({ type: 'result', uuid: 'end-1', subtype: 'success', result: 'Done' }),
    new Date(at + 2000).toISOString(), 'end-1', 1, null);
  db.exec(`INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at)
    VALUES ('proof', '${root}', 'Synthetic matter', 'r', 'open', 1, 1)`);
  db.exec(`INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, created_at, updated_at)
    VALUES ('proof-todo', 'proof', 0, 'Synthetic todo', 'd', 'doing', 1, 1)`);
  db.prepare(`INSERT INTO work_delivery_inputs
    (id, todo_id, origin_session_id, target, message, accepted_at, deadline_at, outcome)
    VALUES ('send-1', 'proof-todo', ?, ?, 'work', 1, 2, ?)`)
    .run(root, JSON.stringify({ verb: 'send', ref }), JSON.stringify({ ref }));
  const turns = new WorkTurnRepository(db);
  evidence.turnsBefore = turns.list(ref).length;

  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const kind = sql.includes('WITH eligible(') ? 'candidates' : sql.includes('SELECT cursor FROM work_turns') ? 'cursor' : null;
    if (kind) {
      mainReads[kind]++;
      if (mainReads[kind] === 1) Atomics.wait(waitCell, 0, 0, 1200);
    }
    return prepare(sql);
  }) as typeof db.prepare;
  let tick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxLagMs = Math.max(maxLagMs, now - tick - 10);
    tick = now;
  }, 10);
  try {
    const job = app.jobQueue.enqueue({ queue: 'neo.pack.sweep', payload: { scope: 'proof' }, runAt: Date.now() });
    const deadline = performance.now() + 30000;
    for (;;) {
      const current = app.jobQueue.getJob(job.id)!;
      if (current.status === 'completed') break;
      assert(!['dead', 'failed'].includes(current.status), JSON.stringify(current));
      assert(performance.now() < deadline, 'the pack sweep did not complete');
      await new Promise((done) => setTimeout(done, 20));
    }
    // A startup sweep may hold the single-flight latch; wait for whichever run records it.
    while (!turns.list(ref).length && performance.now() < deadline)
      await new Promise((done) => setTimeout(done, 20));
  } finally {
    clearInterval(timer);
    db.prepare = prepare;
  }
  evidence.turnsAfter = turns.list(ref).map(({ inputs, ended, complete }) => ({ inputs, ended, complete }));
  Object.assign(evidence, { mainReads, maxLagMs: Math.round(maxLagMs) });
  assert.equal(evidence.turnsBefore, 0);
  assert.deepEqual(evidence.turnsAfter, [{ inputs: ['in-1'], ended: 'success', complete: true }],
    'the sweep records the worker turn');
  assert.deepEqual(mainReads, { candidates: 0, cursor: 0 }, 'catch-up SQL must stay off the event loop');
  assert(maxLagMs < 1000, 'daemon event loop must remain responsive');
  console.log('catch-up responsiveness: PASS');
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/catch-up.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
}
