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
  const id = crypto.randomUUID();
  const ref = { adapter: 'hyperneo', id };
  const now = new Date().toISOString();
  await app.db.createSession({ id, title: 'Reopened worker proof', workspacePath: run, createdAt: now, lastActiveAt: now, status: 'active',
    config: { model: 'claude-sonnet-4-5-20250929', maxTokens: 8192, temperature: 1 },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  recordWorkerStarted(raw, ref);
  const todos = new NeoAskTodoRepository(raw);
  const sessions = new NeoTodoSessionRepository(raw);
  const ask = todos.openMatter({ id: 'reopen', sessionId: `neo:${crypto.randomUUID()}`, projectId: null, originMessageId: null,
    title: 'Reopened worker proof', request: 'Reopened worker proof', createdAt: Date.now() });
  const finish = (key: string, target: Record<string, unknown>) => {
    const todo = todos.addTodo(`todo-${key}`, ask.id, { title: `Finished ${key}`, doneWhen: 'Done', instruction: null, named: null, check: null }, Date.now());
    sessions.create(todo.id, target as never);
    raw.prepare('UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = ?').run(JSON.stringify(ref), todo.id);
    todos.updateTodo(todo, { state: 'done', finishedAt: Date.now() }, Date.now());
  };
  const status = async () => (await app.db.getSession(id))?.status;
  const released = (todoId: string) =>
    (raw.prepare("SELECT value_json FROM pack_facts WHERE pack = 'core' AND key = 'released' AND todo_id = ?").get(todoId) as { value_json: string } | null)?.value_json ?? null;
  const sweep = async (todoId: string) => {
    raw.prepare("UPDATE job_queue SET run_at = ? WHERE queue = 'neo.work.driver.refresh' AND status = 'pending'").run(Date.now());
    const deadline = Date.now() + 60_000;
    while (!released(todoId) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 500));
  };
  finish('first', { verb: 'start', adapter: 'hyperneo' });
  await sweep('todo-first');
  evidence.firstRelease = JSON.parse(released('todo-first') ?? 'null');
  evidence.afterFirst = await status();
  assert.equal(evidence.afterFirst, 'archived');
  await app.db.updateSession(id, { status: 'active' });
  evidence.reopened = await status();
  finish('later', { verb: 'send', ref });
  await sweep('todo-later');
  evidence.laterRelease = JSON.parse(released('todo-later') ?? 'null');
  evidence.afterLater = await status();
  assert.equal(evidence.reopened, 'active');
  assert.equal((evidence.laterRelease as { ok?: boolean } | null)?.ok, true);
  assert.equal(evidence.afterLater, 'archived');
  console.log('PASS: a worker reopened by a later todo was archived again when that todo finished, and its release fact is the archive result.');
} finally {
  writeFileSync(join(run, 'evidence/todo-reopened-worker.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
