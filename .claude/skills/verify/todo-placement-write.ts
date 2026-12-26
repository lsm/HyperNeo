import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoMatterRepository } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoAsk, NeoTodo } from '../../../packages/shared/src/types/neo-ask.ts';

const [mode, directory] = process.argv.slice(2);
assert.equal(mode, 'verify');
const run = resolve(directory);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });

const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket,
  url: `ws://127.0.0.1:${app.server.port}/ws`,
});
hub.registerTransport(transport);
const evidence: Record<string, unknown> = {};
let locked = false;
const db = app.db.getDatabase();
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await transport.connect();
  const store = new NeoMatterRepository(db);
  const sessionId = 'synthetic-neo';
  type Write = Extract<Parameters<typeof store.commitAdd>[0], { placement: unknown }>;
  type Planned = Write['placement']['planned'];
  const card = async (matterId: string) =>
    (await hub.request<{ ok: true; entry: { matter: NeoAsk; todos: NeoTodo[] } }>('operation.invoke', {
      name: 'neo.matter.read', input: { matterId },
    })).entry;
  const source = (id: string) => {
    const matter = store.openMatter({
      id, sessionId, projectId: null, topic: 'Release', originMessageId: `neo-track:${id}`,
      title: id, request: id, createdAt: 1,
    });
    const step = store.addTodo(`${id}-step`, id, {
      title: 'Publish notes', doneWhen: 'Notes exist', check: null, named: null, instruction: null,
    }, 1);
    return { matter, step };
  };
  const add = (todoId: string, after: string[], planned: Planned) =>
    store.commitAdd({
      todoId, now: Date.now(), placement: { request: { sessionId, title: todoId, after, goal: false }, planned },
      draft: {
        title: todoId, instruction: 'Fix the notes.', check: { pack: 'core', kind: 'evidence', params: { path: '/synthetic/result' } },
        named: null, priority: 'normal', plan: false, after,
      },
    });
  const opens = (title: string, step: string): Planned => ({
    kind: 'open', after: [],
    matter: {
      sessionId, originMessageId: `todo:${step}`, projectId: null, topic: 'Release', title,
      request: `Follows Publish notes (${step}).`,
    },
  });
  const whileLocked = async (pending: () => ReturnType<typeof add>, race: () => void) => {
    db.exec('BEGIN IMMEDIATE');
    locked = true;
    let replied = false;
    const result = pending().finally(() => { replied = true; });
    await new Promise((done) => setTimeout(done, 600));
    assert.equal(replied, false, 'the writer must wait for the racing change');
    race();
    db.exec('COMMIT');
    locked = false;
    return result;
  };

  const settling = source('settling');
  const late = await whileLocked(
    () => add('late', [settling.step.id], { kind: 'join', matterId: 'settling', after: [settling.step.id] }),
    () => { store.settleMatter(settling.matter, 'done', 'Released', Date.now()); }
  );
  assert(!late.ok);
  assert.match(late.reason, /^placement_changed:/);
  assert.equal((await card('settling')).todos.some(({ id }) => id === 'late'), false);
  evidence.settledBeforeInsert = late.reason;

  const released = source('released');
  store.updateTodo(released.step, { state: 'done' }, 2);
  const [first, second] = await Promise.all([
    add('first', [released.step.id], opens('first', released.step.id)),
    add('second', [released.step.id], opens('second', released.step.id)),
  ]);
  assert(first.ok && first.todo && !second.ok);
  assert.match(second.reason, /^placement_changed:/);
  const opened = await card(first.todo.askId);
  assert.equal(opened.matter.title, 'first');
  assert.equal(opened.matter.request, `Follows Publish notes (${released.step.id}).`);
  assert.deepEqual(opened.todos.map(({ id, dependsOn }) => ({ id, dependsOn })), [{ id: 'first', dependsOn: [] }]);
  evidence.concurrentFollowers = { opened: opened.matter.title, refused: second.reason };

  const joined = await add('third', [released.step.id], { kind: 'join', matterId: opened.matter.id, after: [] });
  assert(joined.ok && joined.todo?.askId === opened.matter.id);
  assert.deepEqual((await card(opened.matter.id)).todos.map(({ id }) => id), ['first', 'third']);
  assert.deepEqual(store.listOpenMatters().map(({ title }) => title).sort(), ['first', 'released']);
  evidence.retryJoined = true;
} finally {
  if (locked) db.exec('ROLLBACK');
  await transport.close();
  await app.cleanup();
  evidence.resourcesStopped = true;
  writeFileSync(join(run, 'evidence/todo-placement-write.json'), JSON.stringify(evidence, null, 2));
}
console.log(JSON.stringify(evidence));
