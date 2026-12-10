import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { neoFolder } from '../../../packages/daemon/src/lib/neo/folder.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });

const root = 'neo:10000000-0000-4000-8000-000000012960';
const at = new Date(Date.now() - 60_000).toISOString();
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const evidence: Record<string, unknown> = {};
const shape = "WHERE id = ? AND state IN ('todo', 'doing', 'blocked')";
let mainReads = 0;
const lag = () => {
  let max = 0;
  let tick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    max = Math.max(max, now - tick - 10);
    tick = now;
  }, 10);
  return () => (clearInterval(timer), Math.round(max));
};
try {
  const db = app.db.getDatabase();
  await app.db.createSession({
    id: root,
    title: 'Synthetic Neo',
    workspacePath: neoFolder(),
    createdAt: at,
    lastActiveAt: at,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'proof-ask',
    projectId: null,
    sessionId: root,
    originMessageId: 'proof-message',
    title: 'Proof',
    request: 'Proof',
    createdAt: 1,
  });
  const draft = (title: string) => ({
    approvedAt: 1,
    title,
    doneWhen: 'done',
    check: null,
    instruction: null,
    named: null,
  });
  const waiting = store.addTodo('proof-waiting', 'proof-ask', draft('Waiting'), 1).id;
  for (let i = 0; i < 5; i++) store.addTodo(`proof-open-${i}`, 'proof-ask', draft(`Open ${i}`), 1);
  db.prepare(
    "UPDATE neo_todos SET state = 'blocked', blocked_by = 'waiting', wait_json = ? WHERE id = ?"
  ).run(JSON.stringify({ since: 1, reason: 'Synthetic time wait.', reviewAt: 1 }), waiting);
  evidence.before = store.getTodo(waiting);

  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    if (sql.includes(shape) && ++mainReads === 1) Atomics.wait(waitCell, 0, 0, 1200);
    return prepare(sql);
  }) as typeof db.prepare;
  try {
    const stop = lag();
    const job = app.jobQueue.enqueue({ queue: 'neo.work.driver.refresh', payload: { scope: 'proof' }, runAt: Date.now() });
    const deadline = performance.now() + 30000;
    for (;;) {
      const current = app.jobQueue.getJob(job.id)!;
      if (current.status === 'completed') break;
      assert(!['dead', 'failed'].includes(current.status), JSON.stringify(current));
      assert(performance.now() < deadline, 'the driver refresh did not complete');
      await new Promise((done) => setTimeout(done, 20));
    }
    evidence.refreshLagMs = stop();
  } finally {
    db.prepare = prepare;
  }
  const after = store.getTodo(waiting)!;
  evidence.after = { state: after.state, blockedBy: after.blockedBy, wait: after.wait ?? null };
  evidence.mainReads = mainReads;
  assert.notEqual(after.blockedBy, 'waiting', 'a passed time wait ends on refresh');
  assert.equal(after.wait, undefined, 'the ended wait is cleared');
  assert.equal(mainReads, 0, 'the wait refresh must not read todos on the main connection');
  assert((evidence.refreshLagMs as number) < 1000, 'driver refresh must keep the event loop responsive');
  console.log('neo wait refresh off main: PASS');
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/neo-wait-refresh.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
}
