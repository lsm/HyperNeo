import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = resolve(process.argv.at(-1)!);
const home = join(run, 'home');
const data = join(run, 'data');
const evidence = join(run, 'evidence');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
mkdirSync(evidence, { recursive: true });

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db'), workspaceRoot: home }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const passes = 30;
const observed = { passes, attempts: 0, mainThreadTodoLookups: 0, lastCode: '' };
try {
  await app.spaceRuntimeService.ready();
  const raw = app.db.getDatabase();
  const todos = new NeoAskTodoRepository(raw);
  const sessions = new NeoTodoSessionRepository(raw);
  const finishedAt = Date.now() - 60 * 60_000;
  const worker = { adapter: 'claude-code', id: crypto.randomUUID() };
  const ask = todos.openMatter({ id: 'refused', sessionId: `neo:${crypto.randomUUID()}`, projectId: null,
    originMessageId: null, title: 'Refused', request: 'Refused', createdAt: finishedAt });
  const todo = todos.addTodo('todo-refused', ask.id, { title: 'Refused', doneWhen: 'Done',
    instruction: null, named: null, check: null }, finishedAt);
  sessions.create(todo.id, { verb: 'start', adapter: worker.adapter });
  sessions.recordRef(todo.id, worker);
  recordWorkerStarted(raw, worker, { startedBy: ask.sessionId, todoId: todo.id, machine: 'fixture', harness: worker.adapter });
  todos.updateTodo(todo, { state: 'done', finishedAt }, finishedAt);
  sessions.recordReleasePending(todo.id, { code: 'archive_refused', reason: 'unsupported',
    since: finishedAt, at: Date.now() - 10 * 60_000, notified: true });
  const pending = () => JSON.parse((raw.prepare(
    "SELECT value_json AS value FROM pack_facts WHERE todo_id = 'todo-refused' AND pack = 'core' AND key = 'release_pending'"
  ).get() as { value: string }).value) as { code: string; reason: string; since: number; at: number };
  const prepare = raw.prepare.bind(raw);
  raw.prepare = ((sql: string) => {
    if (sql.includes('SELECT t.id, t.title FROM neo_todo_sessions')) observed.mainThreadTodoLookups++;
    return prepare(sql);
  }) as typeof raw.prepare;
  let at = pending().at;
  for (let pass = 0; pass < passes; pass++) {
    const job = app.jobQueue.enqueue({ queue: 'neo.work.driver.refresh', payload: { scope: 'neo' }, runAt: Date.now() });
    const deadline = Date.now() + 30_000;
    while (app.jobQueue.getJob(job.id)?.status !== 'completed' && Date.now() < deadline) await Bun.sleep(50);
    assert.equal(app.jobQueue.getJob(job.id)?.status, 'completed');
    const next = pending();
    if (next.at !== at) observed.attempts++;
    at = next.at;
    observed.lastCode = `${next.code}: ${next.reason}`;
  }
  raw.prepare = prepare;
  console.log(JSON.stringify(observed));
  assert.match(observed.lastCode, /^archive_refused: /);
  assert.equal(observed.attempts, 1);
} finally {
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(observed, null, 2));
  await app.cleanup();
}
