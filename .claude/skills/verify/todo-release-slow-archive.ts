process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const workspace = join(run, 'workspace');
mkdirSync(workspace, { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: workspace }), disableGoalProcessing: true }, verbose: false });
await app.spaceRuntimeService.ready();
await app.jobProcessor.stop();
await waitForSdkBodyCopy(app.db.getDatabase());
const service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
const slow = Promise.withResolvers<void>();
const archive = app.sessionManager.archiveSessionResources.bind(app.sessionManager);
let archives = 0;
app.sessionManager.archiveSessionResources = async (...args) => {
  archives += 1;
  await slow.promise;
  return archive(...args);
};
const evidence: Record<string, unknown> = {};
const within = <T>(what: string, pending: Promise<T>) =>
  Promise.race([
    pending,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out: ${what}`)), 10_000).unref()),
  ]);
try {
  assert.notEqual(app.server.port, 8399);
  const root = `neo:${crypto.randomUUID()}`, worker = crypto.randomUUID(), start = Date.now(), now = new Date(start).toISOString();
  for (const id of [root, worker])
    await app.db.createSession({ id, title: 'Slow archive proof', workspacePath: workspace, createdAt: now, lastActiveAt: now, status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  const db = app.db.getDatabase();
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  recordWorkerStarted(db, { adapter: 'hyperneo', id: worker });
  const ask = service.todos.openMatter({ id: 'slow-archive', sessionId: root, projectId: null, originMessageId: null, title: 'Release', request: 'Release', createdAt: start });
  const todo = service.todos.addTodo('finished-todo', ask.id, { title: 'Finished', doneWhen: 'Done', instruction: null, named: null, check: null }, start);
  service.todoSessions.create(todo.id, { verb: 'start', adapter: 'hyperneo' });
  db.prepare('UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = ?').run(JSON.stringify({ adapter: 'hyperneo', id: worker }), todo.id);
  service.todos.updateTodo(todo, { state: 'done', finishedAt: start }, start);
  const released = () => db.prepare("SELECT value_json FROM pack_facts WHERE todo_id = ? AND pack = 'core' AND key = 'released'").get(todo.id);

  evidence.first = await within('the refresh that starts the slow archive', service.refreshDriverWork());
  evidence.second = await within('the next refresh during the slow archive', service.refreshDriverWork());
  const reached = performance.now() + 10_000;
  while (!archives) {
    assert(performance.now() < reached, 'timed out: the archive call');
    await new Promise((done) => setTimeout(done, 50));
  }
  evidence.during = { archives, status: (await app.db.getSession(worker))?.status, released: !!released() };
  assert.deepEqual(evidence.during, { archives: 1, status: 'active', released: false });
  slow.resolve();
  const deadline = performance.now() + 10_000;
  while (!released()) {
    assert(performance.now() < deadline, 'timed out: the release record');
    await new Promise((done) => setTimeout(done, 50));
  }
  evidence.after = { archives, status: (await app.db.getSession(worker))?.status };
  assert.deepEqual(evidence, {
    first: true,
    second: true,
    during: { archives: 1, status: 'active', released: false },
    after: { archives: 1, status: 'archived' },
  });
  console.log('PASS: refreshes finished while a finished worker was still being archived');
} finally {
  slow.resolve();
  writeFileSync(join(run, 'evidence/todo-release-slow-archive.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
  await service.dispose();
  await app.cleanup();
}
