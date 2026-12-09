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
assert(mode === 'before' || mode === 'verify');
const run = resolve(directory);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
if (mode === 'before') {
  await assert.rejects(import('../../../packages/daemon/src/lib/neo/todo-placement.ts'), { code: 'ERR_MODULE_NOT_FOUND' });
  const baseline = { missingPlacementReproduced: true };
  writeFileSync(join(run, 'evidence/todo-placement-build.json'), JSON.stringify(baseline));
  console.log(JSON.stringify(baseline));
  process.exit(0);
}

const { planNeoTodoPlacement } = await import('../../../packages/daemon/src/lib/neo/todo-placement.ts');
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
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await transport.connect();
  const db = app.db.getDatabase();
  const store = new NeoMatterRepository(db);
  const seed = { sessionId: 'synthetic-neo', projectId: null, topic: 'Release', createdAt: 1 };
  const ask = store.openMatter({ ...seed, id: 'source', originMessageId: 'neo-track:session', title: 'Source', request: 'Release work' });
  const todo = store.addTodo('step', ask.id, { title: 'Publish notes', doneWhen: 'Notes exist', check: null, named: null, instruction: null }, 1);
  const now = 3 * 24 * 60 * 60 * 1000;
  const readCard = (matterId: string) => hub.request<{ ok: true; entry: { matter: NeoAsk; todos: NeoTodo[] } }>('operation.invoke', {
    name: 'neo.matter.read', input: { matterId },
  });
  const request = { sessionId: seed.sessionId, title: 'Follow up', after: [todo.id] };
  const plan = (target: typeof ask | null) => planNeoTodoPlacement(request, {
    matters: [ask, ...(target ? [target] : [])].map((matter) => ({ ask: matter, questions: [] })),
    todos: store.listTodos(ask.id),
    targetedTodos: new Set(),
  }, now);
  const findOrigin = () => store.findMatterByOrigin(seed.sessionId, 'todo:step');
  assert.equal(await findOrigin(), null);
  const live = plan(null);
  assert.deepEqual(live, { kind: 'join', matterId: ask.id, after: [todo.id] });
  store.updateTodo(todo, { state: 'done' }, 2);
  const before = await readCard(ask.id);
  assert.equal(before.entry.todos[0].state, 'done');
  const proposed = plan(null);
  assert.equal(proposed.kind, 'open');
  assert.equal(proposed.matter.originMessageId, 'todo:step');
  assert.equal(proposed.matter.topic, 'Release');
  assert.match(proposed.matter.request, /Publish notes.*step/);
  assert.deepEqual(await readCard(ask.id), before);
  assert.equal(await findOrigin(), null);
  const follower = store.openMatter({ ...proposed.matter, id: 'follower', createdAt: now });
  assert.equal((await readCard(follower.id)).entry.matter.title, 'Follow up');
  assert.deepEqual(plan(await findOrigin()), { kind: 'join', matterId: follower.id, after: [] });
  const unfinished = store.addTodo('unfinished', follower.id, {
    title: 'Follow-up step', doneWhen: 'Finished', check: null, named: null, instruction: null,
  }, now);
  store.settleMatter(follower, 'done', 'Released', now + 1);
  const settled = await findOrigin();
  assert.equal(settled?.status, 'done');
  const refused = plan(settled);
  assert.equal(refused.kind, 'refuse');
  assert.match(refused.reason, /^follow_up_settled:/);
  const closedCard = await readCard(follower.id);
  assert.equal(closedCard.entry.matter.status, 'done');
  assert.equal(store.getTodo(unfinished.id)?.state, 'removed');
  const named = planNeoTodoPlacement({ ...request, askId: follower.id, after: [] }, {
    matters: [{ ask: closedCard.entry.matter, questions: [] }],
    todos: store.listTodos(follower.id),
    targetedTodos: new Set(),
  }, now + 2);
  assert.equal(named.kind, 'refuse', 'an explicitly named settled matter must refuse placement');
  assert.match(named.reason, /^ask_settled:/);
  assert.deepEqual(await readCard(follower.id), closedCard);
  evidence.results = [live.kind, proposed.kind, 'origin join', refused.reason, named.reason];
  evidence.cardStayedUnchanged = true;
} finally {
  await transport.close();
  await app.cleanup();
  evidence.resourcesStopped = true;
  writeFileSync(join(run, 'evidence/todo-placement-build.json'), JSON.stringify(evidence, null, 2));
}
console.log(JSON.stringify(evidence));
