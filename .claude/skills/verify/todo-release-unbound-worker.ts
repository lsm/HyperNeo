process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const app = await createDaemonApp({ config: { ...getConfig({ host: '127.0.0.1', port: 0,
  dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'home') }), disableWorktrees: true, disableGoalProcessing: true }, verbose: false });
await app.spaceRuntimeService.ready();
const raw = app.db.getDatabase();
const evidence: Record<string, unknown> = {};
try {
  assert.notEqual(app.server.port, 8399);
  const now = new Date().toISOString();
  const old = Date.now() - 30 * 24 * 60 * 60_000;
  const workers = { done: crypto.randomUUID(), removed: crypto.randomUUID(), reused: crypto.randomUUID(), unbound: crypto.randomUUID(), refused: crypto.randomUUID(), live: crypto.randomUUID() };
  for (const id of Object.values(workers)) await app.db.createSession({ id, title: 'Unbound release proof', workspacePath: run,
    createdAt: now, lastActiveAt: now, status: 'active', config: { model: 'claude-sonnet-4-5-20250929', maxTokens: 8192, temperature: 1 },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  const todos = new NeoAskTodoRepository(raw);
  const sessions = new NeoTodoSessionRepository(raw);
  const ask = todos.openMatter({ id: 'unbound', sessionId: `neo:${crypto.randomUUID()}`, projectId: null, originMessageId: null,
    title: 'Unbound release proof', request: 'Unbound release proof', createdAt: old });
  const finished = (key: string) => todos.updateTodo(todos.addTodo(`todo-${key}`, ask.id,
    { title: `Finished ${key}`, doneWhen: 'Done', instruction: null, named: null, check: null }, old),
    { state: 'done', finishedAt: old }, old);
  for (const [key, id] of Object.entries(workers)) {
    recordWorkerStarted(raw, { adapter: 'hyperneo', id }, { startedBy: 'neo', todoId: `todo-${key}`, machine: 'synthetic', harness: 'hyperneo', released: key === 'refused' });
    const todo = finished(key);
    if (key === 'removed') todos.updateTodo(todo, { state: 'removed' }, old);
    if (['done', 'removed', 'reused'].includes(key))
      sessions.bind(todo.id, { adapter: 'hyperneo', id }, old);
  }
  const live = todos.addTodo('todo-follow-up', ask.id, { title: 'Follow up', doneWhen: 'Done', instruction: null, named: null, check: null }, old);
  sessions.create(live.id, { verb: 'send', ref: { adapter: 'hyperneo', id: workers.live } });
  todos.updateTodo(live, { state: 'doing', startedAt: Date.now() }, Date.now());
  const next = todos.addTodo('todo-next', ask.id, { title: 'Next', doneWhen: 'Done', instruction: null, named: null, check: null }, old);
  sessions.bind(next.id, { adapter: 'hyperneo', id: workers.reused }, Date.now());
  evidence.bindingRows = raw.prepare("SELECT todo_id FROM neo_todo_sessions WHERE todo_id LIKE 'todo-%' ORDER BY todo_id").all();
  assert.deepEqual((evidence.bindingRows as { todo_id: string }[]).map((row) => row.todo_id), ['todo-done', 'todo-follow-up', 'todo-next', 'todo-removed', 'todo-reused']);
  raw.prepare("UPDATE job_queue SET run_at = ? WHERE queue = 'neo.work.driver.refresh' AND status = 'pending'").run(Date.now());
  const status = async (id: string) => (await app.db.getSession(id))?.status;
  const deadline = Date.now() + 60_000;
  while (((await status(workers.unbound)) !== 'archived' || (await status(workers.refused)) !== 'archived') && Date.now() < deadline) await new Promise((done) => setTimeout(done, 500));
  evidence.unboundStatus = await status(workers.unbound);
  evidence.refusedStatus = await status(workers.refused);
  evidence.liveStatus = await status(workers.live);
  evidence.releasedFacts = raw.prepare("SELECT todo_id FROM pack_facts WHERE pack = 'core' AND key LIKE 'released%' ORDER BY todo_id").all();
  evidence.bound = [await status(workers.done), await status(workers.removed), await status(workers.reused)];
  evidence.stamps = raw.prepare(`SELECT todo_id, released_at IS NOT NULL AS released,
    archived_at IS NOT NULL AS archived FROM work_started_sessions
    WHERE todo_id IN ('todo-done','todo-removed','todo-reused') ORDER BY todo_id`).all();
  assert.deepEqual(evidence.bound, ['archived', 'archived', 'active']);
  assert.deepEqual(evidence.stamps, [
    { todo_id: 'todo-done', released: 1, archived: 1 },
    { todo_id: 'todo-removed', released: 1, archived: 1 },
    { todo_id: 'todo-reused', released: 0, archived: 0 },
  ]);
  assert.equal(evidence.unboundStatus, 'archived', 'a finished todo with no session binding still archives its worker');
  assert.equal(evidence.refusedStatus, 'archived', 'a session left by a refused start is archived with its todo');
  assert.equal(evidence.liveStatus, 'active', 'a worker a live todo is bound to stays open');
  console.log('PASS: the daemon refresh archived the worker of a finished todo that has no session binding and kept the worker a live todo is bound to.');
} finally {
  writeFileSync(join(run, 'evidence/todo-release-unbound.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
