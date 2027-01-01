import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoMatterRepository } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
import { NeoTodoSessionRepository, neoTodoSessionReads } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
for (const name of ['gh', 'claude', 'security', 'open', 'ps'])
  writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const app = await createDaemonApp({
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true },
  verbose: false,
});
const rpc = async (name: string, input: unknown) => {
  const child = Bun.spawn([process.execPath, new URL('./rpc.ts', import.meta.url).pathname, name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
  });
  const { reply } = JSON.parse(await new Response(child.stdout).text());
  assert.equal(await child.exited, 0);
  assert(!reply.error, JSON.stringify(reply));
  return reply.value ?? reply;
};
try {
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const { sessionId } = await rpc('neo.open', {});
  assert.equal(typeof sessionId, 'string');
  const db = app.db.getDatabase();
  const store = new NeoMatterRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  assert.equal(await sessions.hasQueueWork(), false);
  const root = 'queue-fixture-parent';
  const child = 'queue-fixture-child';
  const timestamp = Date.now();
  for (const [id, parentId] of [[root, null], [child, root]] as const) {
    store.openMatter({ id, parentId, projectId: null, sessionId, originMessageId: null,
      title: id, sourcePlan: null, request: 'Synthetic queue test', createdAt: timestamp });
  }
  const add = (id: string, matter: string, dependsOn?: string[]) => store.addTodo(id, matter, {
    title: id, doneWhen: 'Recorded result', check: null, instruction: 'Synthetic run', named: null, dependsOn,
  }, timestamp);
  const ref = { adapter: 'hyperneo', id: sessionId } as const;
  for (const [id, matter, dependsOn] of [['ready', root], ['running', root], ['waiting', root, ['failed']], ['failed', child]] as const) {
    const todo = add(id, matter, dependsOn ? [...dependsOn] : undefined);
    sessions.create(todo.id, { verb: 'send', ref });
    store.updateTodo(todo, { approvedAt: timestamp }, timestamp);
  }
  sessions.bind('running', ref, timestamp);
  store.updateTodo(store.getTodo('running')!, { state: 'doing', startedAt: timestamp }, timestamp);
  store.updateTodo(store.getTodo('failed')!, { state: 'blocked', blockedBy: 'failure', blockedReason: 'Synthetic dependency failure' }, timestamp);
  store.settleMatter(store.getMatter(child)!, 'done', 'Retained dependency history', timestamp);
  const firstWork = (holds: Record<string, string | null>) =>
    app.db.gateway.call(neoTodoSessionReads, 'queueFacts', holds);
  assert.equal(await sessions.hasQueueWork(), true);
  const available = await firstWork({});
  const held = await firstWork({ ready: 'tracker_pending: synthetic pending work' });
  assert.deepEqual(available.candidates.map((x) => x.id), ['ready']);
  assert.deepEqual(available.running.map((x) => x.title), ['running']);
  assert.equal(held.candidates.length, 0);
  assert.deepEqual(available, sessions.queueFacts());
  assert.deepEqual(held, sessions.queueFacts({ ready: 'tracker_pending: synthetic pending work' }));
  const snapshot = await rpc('neo.snapshot', {});
  const cutoff = timestamp - 300000;
  assert.equal(await sessions.mayHaveWorkersToRelease(), false);
  const complete = add('completed-fixture-worker', root);
  sessions.create(complete.id, { verb: 'send', ref });
  sessions.bind(complete.id, ref, timestamp);
  store.updateTodo(complete, { state: 'done', finishedAt: timestamp }, timestamp);
  assert.equal(await sessions.mayHaveWorkersToRelease(), true);
  const eligible = await sessions.read('finishedWorkers', cutoff);
  assert(eligible.some(({todoId}) => todoId === complete.id));
  assert.deepEqual(eligible, sessions.finishedWorkers(cutoff));
  sessions.recordReleased(complete.id, { kept: 'shared' });
  assert.equal(await sessions.mayHaveWorkersToRelease(), false);
  const released = await sessions.read('finishedWorkers', cutoff);
  assert(!released.some(({todoId}) => todoId === complete.id));
  assert.deepEqual(released, sessions.finishedWorkers(cutoff));
  assert.equal(snapshot.ok, true);
  const insertFact = db.prepare("INSERT INTO pack_facts(todo_id,pack,key,value_json) VALUES (?,'core',?,?)");
  const finish = (id: string) => {
    const todo = add(id, root);
    return store.updateTodo(todo, { state: 'done', finishedAt: timestamp }, timestamp);
  };
  const resumeWorker = async (id: string, adapter: 'hyperneo' | 'claude-desktop', daemon: string | undefined, kept: string) => {
    const todo = finish(id);
    const bound = { adapter, id, ...(daemon ? { daemon } : {}) };
    sessions.create(id, { verb: 'send', ref: bound });
    sessions.bind(id, bound, timestamp);
    sessions.recordReleased(id, { kept });
    const results = await sessions.read('finishedWorkers', cutoff);
    assert(results.some(({todoId}) => todoId === todo.id));
    assert.equal(await sessions.mayHaveWorkersToRelease(), true);
    db.prepare("DELETE FROM pack_facts WHERE todo_id = ?").run(id);
    db.prepare("DELETE FROM neo_todo_sessions WHERE todo_id = ?").run(id);
    assert.equal(await sessions.mayHaveWorkersToRelease(), false);
  };
  await resumeWorker('manual-archive-ref', 'claude-desktop', undefined, 'manual_archive');
  await resumeWorker('remote-retry-ref', 'hyperneo', 'synthetic-daemon', 'remote_worker');
  const prepared = finish('prepared-worker');
  insertFact.run(prepared.id, 'prepared:fixture-preparation', JSON.stringify({adapter:'hyperneo',id:'prepared-ref'}));
  assert.equal(await sessions.mayHaveWorkersToRelease(), true);
  assert((await sessions.read('finishedWorkers', cutoff)).some(({todoId}) => todoId === prepared.id));
  db.prepare("DELETE FROM pack_facts WHERE todo_id = ?").run(prepared.id);
  assert.equal(await sessions.mayHaveWorkersToRelease(), false);
  const owned = finish('owned-worker');
  db.prepare("INSERT INTO work_started_sessions(adapter,id,started_at,kind,todo_id) VALUES ('hyperneo','owned-ref',?,'worker',?)").run(timestamp,owned.id);
  assert.equal(await sessions.mayHaveWorkersToRelease(), true);
  assert((await sessions.read('finishedWorkers', cutoff)).some(({todoId}) => todoId === owned.id));
  db.prepare("UPDATE work_started_sessions SET archived_at = ? WHERE id = 'owned-ref'").run(timestamp);
  assert.equal(await sessions.mayHaveWorkersToRelease(), false);
  insertFact.run(owned.id, 'release_pending:' + JSON.stringify(['hyperneo','owned-ref']), JSON.stringify({reason:'Wait for fixture',since:timestamp,notified:false}));
  assert.equal(await sessions.mayHaveWorkersToRelease(), true);
  assert((await sessions.read('finishedWorkers', cutoff)).some(({todoId}) => todoId === owned.id));
  db.prepare("DELETE FROM pack_facts WHERE todo_id = ?").run(owned.id);
  assert.equal(await sessions.mayHaveWorkersToRelease(), false);
  db.prepare("INSERT INTO pack_facts(rowid,todo_id,pack,key,value_json) VALUES (1000000,?,'core','history','true')").run(owned.id);
  assert.equal(await sessions.mayHaveWorkersToRelease(), true);
  assert.deepEqual(await sessions.read('finishedWorkers', cutoff), []);
  const fixture = snapshot.todoAsks.find((row: {ask: {id: string}}) => row.ask.id === root);
  assert(fixture);
  const observed = { candidates: available.candidates.map((x) => x.id), running: available.running.map((x) => x.title), held: held.candidates.map((x) => x.id), snapshotTodos: fixture.todos.map((x: {id: string}) => x.id).sort() };
  writeFileSync(join(run, 'evidence', 'todo-sweep-presence.json'), JSON.stringify(observed, null, 2));
  console.log(JSON.stringify(observed));
} finally {
  await app.cleanup();
}
