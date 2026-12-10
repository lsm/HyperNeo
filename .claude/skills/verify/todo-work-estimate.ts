import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { decideCodingSessionTarget } from '../../../packages/daemon/src/lib/neo/packs/coding/session-target.ts';
import { createModelRoutingPack } from '../../../packages/daemon/src/lib/neo/packs/model-routing/pack.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import type { Provider } from '../../../packages/daemon/src/lib/providers/types.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { catalogModel, driverCodingLines } from '../../../packages/daemon/tests/unit/helpers/coding-lines.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { seedHistoricalAsk } from './accepted-ask-fixtures.ts';

const [mode, directory] = process.argv.slice(2);
const run = resolve(directory);
assert.equal(mode, 'verify');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));

mkdirSync(join(run, 'workspace'), { recursive: true });
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: createLocalSocket,
});
hub.registerTransport(transport);
const evidence: Record<string, unknown> = {};

try {
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  await transport.initialize();
  const sessionId = 'neo:todo-work-estimate';
  await app.db.createSession({
    id: sessionId,
    title: 'Synthetic work estimates',
    workspacePath: join(run, 'workspace'),
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  const db = app.db.getDatabase();
  new NeoRepository(db).reserveBinding({ sessionId, kind: 'neo', projectId: null });
  const store = new NeoAskTodoRepository(db);
  const matter = seedHistoricalAsk(store, sessionId, { title: 'Estimate work', request: 'Capture work size' });
  const registry = app.sessionManager.getOperationRegistry();
  const mcp = createOperationMcpHandler(registry, () => ({ sessionId, role: 'neo' }));
  const operation = async (name: string, input: Record<string, unknown>) => {
    const reply = await mcp({ name, input });
    return JSON.parse(reply.content[0].text);
  };
  const draft = (title: string) => ({
    title,
    plan: false,
    instruction: 'Investigate the synthetic issue.',
    check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'result.txt') } },
    after: [],
  });
  const add = (title: string, fields: Record<string, unknown> = {}) =>
    operation('neo.todo.add', { ...draft(title), askId: matter.id, ...fields });
  const propose = (todo: Record<string, unknown>) =>
    operation('neo.matter.propose', { title: matter.title, request: matter.request, sourcePlan: null, todos: [todo] });
  const refusal = (value: { ok: boolean; reason: string }, reason: RegExp) => {
    assert.equal(value.ok, false, JSON.stringify(value));
    assert.match(value.reason, reason);
  };
  evidence.missing = await add('Missing kind');
  refusal(evidence.missing as { ok: boolean; reason: string }, /work_kind.*investigate/);
  refusal(await add('Unknown kind', { named: { workKind: 'unknown' } }), /work_kind.*general/);
  refusal(await propose(draft('Missing kind in proposal')), /work_kind.*design/);
  refusal(await add('Missing estimate', { named: { workKind: 'investigate' } }), /estimate/);
  refusal(await add('Wrong estimate shape', { named: { workKind: 'operate' }, estimate: { files: 1, lines: 2, testLines: 0, by: 'neo' } }), /estimate/);

  const estimate = { steps: 2, by: 'neo' };
  const added = await add('Investigation', { named: { workKind: 'investigate' }, estimate });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.deepEqual(added.todo.estimate, estimate);
  const edited = await operation('neo.todo.edit', { todoId: added.todo.id, title: 'Overwrite', estimate: { steps: 3, by: 'neo' } });
  assert.equal(edited.ok ?? edited.kind === 'completed', false, JSON.stringify(edited));
  assert.match(JSON.stringify(edited), /estimate/);

  await app.settingsManager.updateGlobalSettings({ neo: { packs: ['coding'] } });
  const review = await add('Review', { named: { workKind: 'coding.review' } });
  assert.equal(review.ok, true, JSON.stringify(review));
  assert.equal(review.todo.estimate, undefined);
  await app.settingsManager.updateGlobalSettings({ neo: { packs: [] } });
  refusal(await add('Disabled kind', { named: { workKind: 'coding.review' } }), /work_kind/);

  const byDesign = { files: 1, lines: 12, testLines: 0, by: 'design' };
  const proposed = await propose({ ...draft('Design work'), named: { workKind: 'design' }, estimate: byDesign });
  assert.equal(proposed.ok, true, JSON.stringify(proposed));
  assert.deepEqual(proposed.todos.find((todo: { title: string }) => todo.title === 'Design work').estimate, byDesign);

  const generated = await invokeOperation(
    registry, 'neo.todo.add', { ...draft('Daemon step'), askId: matter.id },
    { source: 'internal', sessionId, role: 'neo' },
  );
  assert.equal(generated.kind, 'completed');
  assert.equal((generated.value as { ok: boolean }).ok, true, JSON.stringify(generated));

  const publicRead = await hub.request<{ ok: boolean; entry: { todos: { id: string; title: string; estimate?: unknown }[] } }>(
    'operation.invoke', { name: 'neo.matter.read', input: { matterId: matter.id } },
  );
  assert.equal(publicRead.ok, true);
  assert.deepEqual(publicRead.entry.todos.map(({ title }) => title), ['Investigation', 'Review', 'Design work', 'Daemon step']);
  assert.deepEqual(publicRead.entry.todos[0].estimate, estimate);
  assert.equal(publicRead.entry.todos[3].estimate, undefined);
  evidence.todos = publicRead.entry.todos.map(({ title, estimate }) => ({ title, estimate }));

  const catalog = [catalogModel('fixture-write', 'fixture'), catalogModel('fixture-review', 'fixture')];
  db.prepare(
    `INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
     VALUES ('model-routing', 'global', '', 'routes', ?, 'human', 1)`,
  ).run(JSON.stringify([
    { kind: 'coding.write', lines: [{ provider: 'fixture', model: 'fixture-write' }] },
    { kind: 'coding.review', lines: [{ provider: 'fixture', model: 'fixture-review' }] },
  ]));
  const provider = {
    isAvailable: async () => true,
    getAuthStatus: async () => ({ isAuthenticated: true }),
  } as Provider;
  const routing = createModelRoutingPack({ database: () => db, provider: () => provider });
  const lines = { ...driverCodingLines(catalog), rank: routing.rankLines! };
  const target = { verb: 'start', adapter: 'hyperneo', model: 'fixture-write' } as const;
  const picked = [];
  for (const [index, model] of [[1, 'fixture-review'], [3, 'fixture-write']] as const) {
    const todo = store.getTodo(publicRead.entry.todos[index].id);
    assert(todo);
    const chosen = await decideCodingSessionTarget(db, todo, target, lines);
    assert('value' in chosen && chosen.value?.verb === 'start', JSON.stringify(chosen));
    assert.equal(chosen.value.model, model);
    picked.push(model);
  }
  evidence.routedModels = picked;
} finally {
  await transport.close();
  await app.cleanup();
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/todo-work-estimate.json'), JSON.stringify(evidence, null, 2));
}
console.log(JSON.stringify({ verified: true, recordedTodos: 4, routedModels: 2 }));
