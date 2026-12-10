import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { neoFolder } from '../../../packages/daemon/src/lib/neo/folder.ts';
import type { OperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const dir of ['workspace', 'evidence']) mkdirSync(join(run, dir), { recursive: true });

const root = 'neo:10000000-0000-4000-8000-000000012303';
const held = '10000000-0000-4000-8000-000000012304';
const gone = '10000000-0000-4000-8000-000000012305';
const at = Date.now() - 60_000;
const refusals: Record<string, { ok: false; reason: string; detail: string } | undefined> = {};
const reads: { id: string; result: unknown }[] = [];
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const evidence: Record<string, unknown> = { reads };
const real = app.sessionManager.getOperationRegistry.bind(app.sessionManager);
app.sessionManager.getOperationRegistry = (): OperationRegistry => {
  const registry = real();
  const status = registry.get('work.status')!;
  return {
    entries: registry.entries,
    get: (name) =>
      name !== 'work.status'
        ? registry.get(name)
        : {
            ...status,
            execute: async (input, caller) => {
              const id = (input as { ref: { id: string } }).ref.id;
              const result = refusals[id] ?? (await status.execute(input, caller));
              reads.push({ id, result });
              return result;
            },
          },
  };
};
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
const refresh = async () => {
  const job = app.jobQueue.enqueue({ queue: 'neo.work.driver.refresh', payload: { scope: 'neo' }, runAt: Date.now() });
  const deadline = performance.now() + 25000;
  while (performance.now() < deadline) {
    const current = app.jobQueue.getJob(job.id)!;
    if (current.status === 'completed') return;
    assert.notEqual(current.status, 'dead', JSON.stringify(current));
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error('driver refresh did not complete');
};
try {
  const db = app.db.getDatabase();
  await session(root, 'Synthetic Neo', neoFolder());
  for (const id of [held, gone]) await session(id, `Worker ${id.slice(-5)}`, join(run, 'workspace'));
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  store.openMatter({ id: 'ask', title: 'Busy status', request: 'Todos for workers whose saved row is stale', sessionId: root, projectId: null, originMessageId: null, createdAt: at });
  const synced = (id: string, status: string) =>
    db.prepare(`INSERT OR REPLACE INTO work_sessions (adapter, id, name, status, last_activity_at, updated_at)
      VALUES ('hyperneo', ?, 'W', ?, 1, 0)`).run(id, status);
  const add = async (todoId: string, worker: string) => {
    store.addTodo(todoId, 'ask', { approvedAt: at, dependsOn: [], title: todoId, doneWhen: 'Done', check: null, instruction: `Do ${todoId}`, named: null }, at);
    await sessions.write('queueOn', todoId, { adapter: 'hyperneo', id: worker }, `Do ${todoId}`);
  };
  const sent = (id: string) => sessions.inputs.list(id).map((row) => row.message);
  const todo = (id: string) => store.getTodo(id)!;
  const released = (id: string) => {
    const { state, startedAt, blockedReason } = todo(id);
    return { state, startedAt, blockedReason };
  };

  refusals[held] = { ok: false, reason: 'busy', detail: 'Status is being reconciled.' };
  synced(held, 'done');
  await add('held', held);
  await refresh();
  synced(held, 'done');
  await refresh();
  const savedRow = db.prepare(`SELECT status FROM work_sessions WHERE adapter = 'hyperneo' AND id = ?`).get(held);
  assert.deepEqual(sent('held'), [], 'a busy direct read holds the send despite a saved done row');
  assert.equal(todo('held').state, 'todo');
  assert.equal(todo('held').startedAt, null);
  assert.match(todo('held').reason ?? '', /^Waiting for worker hyperneo:/);
  assert(reads.some((read) => read.id === held), 'the queue read status directly');
  evidence.whileBusy = { savedRow, reason: todo('held').reason };

  refusals[held] = undefined;
  await refresh();
  assert.notEqual(todo('held').startedAt, null, 'the queue releases the send once status reads idle');
  evidence.releasedAfterBusy = released('held');

  refusals[gone] = { ok: false, reason: 'not_found', detail: 'No such worker.' };
  synced(gone, 'done');
  await add('gone', gone);
  await refresh();
  assert.notEqual(todo('gone').startedAt, null, 'a not_found read releases the send');
  evidence.releasedOnNotFound = released('gone');
  evidence.verified = true;
  console.log(`VERIFIED: a busy direct status read holds a queued todo over a saved done row; not_found releases it.`);
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
