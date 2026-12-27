process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { workerWorkLocations } from '../../../packages/daemon/src/lib/work-locations.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { recordWorkArchived, recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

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
  const now = new Date().toISOString();
  const folder = join(run, 'worker');
  const places = { legacy: join(workerWorkLocations(folder).scratch, 'old-probe'), worker: folder, probe: join(workerWorkLocations(folder, 'todo-probe').scratch, 'rcprobe'), other: join(run, 'elsewhere'), orphan: join(run, 'orphan'), bound: join(run, 'bound') };
  const ids = { legacy: crypto.randomUUID(), worker: crypto.randomUUID(), probe: crypto.randomUUID(), other: crypto.randomUUID(), orphan: crypto.randomUUID(), bound: crypto.randomUUID() };
  for (const key of ['legacy', 'worker', 'probe', 'other', 'orphan', 'bound'] as const) {
    mkdirSync(places[key], { recursive: true });
    await app.db.createSession({ id: ids[key], title: `Probe proof ${key}`, workspacePath: places[key],
      createdAt: now, lastActiveAt: now, status: 'active', config: { model: 'claude-sonnet-4-5-20250929', maxTokens: 8192, temperature: 1 },
      metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  }
  recordWorkerStarted(raw, { adapter: 'hyperneo', id: ids.worker });
  const todos = new NeoAskTodoRepository(raw);
  const sessions = new NeoTodoSessionRepository(raw);
  const ask = todos.openMatter({ id: 'probe', sessionId: `neo:${crypto.randomUUID()}`, projectId: null, originMessageId: null,
    title: 'Probe proof', request: 'Probe proof', createdAt: Date.now() });
  const todo = todos.addTodo('todo-probe', ask.id, { title: 'Verify with a probe', doneWhen: 'Done', instruction: null, named: null, check: null }, Date.now());
  sessions.create(todo.id, { verb: 'start', adapter: 'hyperneo' });
  raw.prepare('UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = ?').run(JSON.stringify({ adapter: 'hyperneo', id: ids.worker }), todo.id);
  todos.updateTodo(todo, { state: 'done', finishedAt: Date.now() }, Date.now());
  if (process.argv.includes('archived-first')) {
    while (Date.now() <= todos.getTodo(todo.id)!.finishedAt!) await new Promise((done) => setTimeout(done, 1));
    app.db.updateSession(ids.worker, { status: 'archived' });
    recordWorkArchived(raw, { adapter: 'hyperneo', id: ids.worker }, 'todo release');
  }
  const workerRef = (id: string) => ({ adapter: 'hyperneo', id });
  const oldFinish = Date.now() - 8 * 24 * 60 * 60_000;
  const original = todos.addTodo('todo-replaced', ask.id, { title: 'Finished with a replacement', doneWhen: 'Done', instruction: null, named: null, check: null }, oldFinish - 60_000);
  sessions.create(original.id, { verb: 'start', adapter: 'hyperneo' });
  raw.prepare('UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = ?')
    .run(JSON.stringify(workerRef(ids.other)), original.id);
  todos.updateTodo(original, { state: 'done', finishedAt: oldFinish }, oldFinish);
  sessions.recordReleased(original.id, { ok: true, value: { archived: true } });
  for (const id of [ids.orphan, ids.bound]) {
    recordWorkerStarted(raw, workerRef(id), { startedBy: ask.sessionId, todoId: original.id, machine: 'fixture', harness: 'hyperneo' });
  }
  const live = todos.addTodo('todo-live', ask.id, { title: 'Keep the still-bound worker', doneWhen: 'Done', instruction: null, named: null, check: null }, Date.now());
  sessions.create(live.id, { verb: 'send', ref: workerRef(ids.bound) });
  raw.prepare('UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = ?')
    .run(JSON.stringify(workerRef(ids.bound)), live.id);
  todos.updateTodo(live, { state: 'doing' }, Date.now());
  const refresh = raw.prepare("UPDATE job_queue SET run_at = ? WHERE queue = 'neo.work.driver.refresh' AND status = 'pending' RETURNING id").get(Date.now()) as { id: string } | null;
  assert.ok(refresh, 'the driver refresh is queued');
  const refreshStatus = () => (raw.prepare('SELECT status FROM job_queue WHERE id = ?').get(refresh.id) as { status: string }).status;
  const deadline = Date.now() + 60_000;
  while (refreshStatus() !== 'completed' && Date.now() < deadline) await new Promise((done) => setTimeout(done, 500));
  assert.equal(refreshStatus(), 'completed');
  const status = async (id: string) => (await app.db.getSession(id))?.status;
  evidence.legacy = await status(ids.legacy);
  assert.equal(evidence.legacy, 'archived');
  evidence.probeFolder = places.probe;
  evidence.workerStatus = await status(ids.worker);
  evidence.probeStatus = await status(ids.probe);
  evidence.otherStatus = await status(ids.other);
  evidence.supersededStatus = await status(ids.orphan);
  evidence.boundStatus = await status(ids.bound);
  evidence.probeRecord = raw.prepare('SELECT claimed_by AS claimedBy, archive_reason AS archiveReason FROM work_started_sessions WHERE adapter = ? AND id = ?').get('hyperneo', ids.probe);
  evidence.releaseFacts = raw.prepare("SELECT todo_id, key, value_json FROM pack_facts WHERE pack = 'core' AND key IN ('released', 'release_pending')").all();
  assert.equal(evidence.workerStatus, 'archived');
  assert.equal(evidence.probeStatus, 'archived');
  assert.equal(evidence.otherStatus, 'active');
  assert.equal(evidence.boundStatus, 'active');
  assert.equal(evidence.supersededStatus, 'archived', 'release the old worker after its replacement was released');
  assert.deepEqual({ ...(evidence.probeRecord as object) }, { claimedBy: 'todo-probe', archiveReason: 'todo release' });
  console.log('PASS: the refresh job archived the finished worker and the probe session it opened in its scratch folder, recorded the probe as owned by the todo, and left an unrelated session active.');
} finally {
  writeFileSync(join(run, 'evidence/todo-release-probe-sessions.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
