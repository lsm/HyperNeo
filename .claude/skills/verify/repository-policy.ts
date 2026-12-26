import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import { seedHistoricalAsk } from './accepted-ask-fixtures.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { createWorkVerbOperations } from '../../../packages/daemon/src/lib/drivers/work-operations.ts';
import { neoStartPlace } from '../../../packages/daemon/src/lib/neo/start-place.ts';
import { createCodingStartPlacePolicy } from '../../../packages/daemon/src/lib/neo/packs/coding/start-place.ts';
import { createArtifactReferenceResolve } from '../../../packages/daemon/src/lib/artifacts/resolve-operation.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'workspace'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const app = await createDaemonApp({ config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }), verbose: false });
const db = app.db.getDatabase(), store = new NeoAskTodoRepository(db), sessions = new NeoTodoSessionRepository(db);
const root = 'neo:10000000-0000-4000-8000-000000000004';
const observed: Record<string, unknown> = { receipts: [], surface: 'Actual daemon MCP admission and artifact RPC, real start-place pipeline; scripted adapter start and PR-summary network boundaries' };
let starts = 0;
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws` });
hub.registerTransport(transport);
try {
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await app.db.createSession({ id: root, title: 'Synthetic repository policy', workspacePath: join(run, 'workspace'), createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const start = createWorkVerbOperations({
    daemonName: 'synthetic',
    adapters: () => [{ id: 'synthetic', capabilities: ['start'], find: () => [], start: async (input) => {
      starts++;
      return { ok: true, value: { ref: { adapter: 'synthetic', id: `worker-${starts}` }, title: input.title, place: input.place, status: 'running', lastActivityAt: Date.now() } };
    } }],
    remote: { list: () => [], invoke: async () => { throw new Error('No remote calls'); } },
    isOpenTodo: (id, owner) => store.getTodo(id)?.askId === 'policy' && owner === root,
    acceptedTodo: (id) => !!store.getTodo(id),
    startPlace: neoStartPlace({ db, machine: 'synthetic', workspaceRoot: join(run, 'workspace'), policy: createCodingStartPlacePolicy(db) }),
  }).find((op) => op.name === 'work.start')!;
  const reference = createArtifactReferenceResolve(() => db, join(run, 'data'), join(run, 'home'), async (target) => ({ url: `https://${target.repository}/pull/${target.number}`, repository: target.repository, number: target.number, title: 'Synthetic PR', body: '', state: 'OPEN', headSha: 'a'.repeat(40), checks: 'passing', review: 'approved', changedFiles: 0, files: [], filesTruncated: false }));
  const original = app.sessionManager.getOperationRegistry();
  const registry = createOperationRegistry(original.entries.map((op) => op.name === start.name ? start : op.name === reference.name ? reference : op));
  app.sessionManager.setOperationRegistryProvider(() => registry);
  const mcp = createOperationMcpHandler(registry, () => ({ sessionId: root, role: 'neo' }));
  const call = async (name: string, input: unknown, expected = true) => {
    const reply = await mcp({ name, input: withTodoOperationWork(name, input) });
    assert(!reply.isError, JSON.stringify(reply));
    const result = JSON.parse(reply.content[0].text);
    (observed.receipts as unknown[]).push({ name, input, result });
    assert.equal(result.ok, expected, JSON.stringify(result));
    return result;
  };
  const retryDraft = { plan: false, after: [], title: 'Recorded retry', check: { pack: 'coding', kind: 'pr_merged', params: { urls: ['https://github.com/synthetic/retry/pull/1'] } } };
  const retryInput = { title: 'Repository read budget', sourcePlan: null, goal: false, request: 'Keep the same card', todos: [retryDraft] };
  seedHistoricalAsk(store, root, retryInput);
  const opened = await call('neo.matter.propose', retryInput);
  const prepare = db.prepare;
  let repositoryStatements = 0;
  db.prepare = (...args: Parameters<typeof prepare>) => {
    if (/^SELECT repo FROM (neo_matters|pack_coding_todos)|^SELECT DISTINCT p.repo/.test(args[0])) repositoryStatements++;
    return Reflect.apply(prepare, db, args);
  };
  try {
    const retried = await call('neo.matter.propose', { ...retryInput, todos: Array.from({ length: 20 }, () => retryDraft) });
    assert.deepEqual(retried.todos.map((todo: { id: string }) => todo.id), [opened.todos[0].id]);
    assert.equal(repositoryStatements, 3, 'one ask scope and one stored todo read per operation');
    observed.repositoryStatements = repositoryStatements;
  } finally { db.prepare = prepare; }
  store.openMatter({ id: 'policy', title: 'Repository policy', sourcePlan: null, request: 'Preserve placement', sessionId: root, projectId: null, originMessageId: 'neo-track:policy', createdAt: 1 });
  db.prepare('UPDATE neo_matters SET repo = ? WHERE id = ?').run('github.com/synthetic/ask', 'policy');
  const check = { pack: 'core', kind: 'evidence', params: {} };
  store.addTodo('repository-context','policy',{title:'Known repository',doneWhen:'Observed',check:null,instruction:null,named:null},1,'github.com/synthetic/ask');
  const target = { verb: 'start', adapter: 'hyperneo' };
  for (const rule of [check, { pack: 'coding', kind: 'pr_merged', params: { urls: [] } }]) {
    const refused = await call('neo.todo.add', { plan: false, after: [], askId: 'policy', title: 'Missing place', check: rule, instruction: 'Work', target }, false);
    assert(refused.reason.startsWith('place_required:'));
    assert.equal(store.listTodos('policy').length, 1);
  }
  const bad = await call('neo.todo.add', { plan: false, after: [], askId: 'policy', title: 'Invalid check', check: { pack: 'core', kind: 'unknown', params: {} }, instruction: 'Work', target }, false);
  assert(bad.reason.startsWith('check_refused:'));
  const added = await call('neo.todo.add', { plan: false, after: [], askId: 'policy', title: 'Stored work', check });
  const id = added.todo.id, before = store.getTodo(id);
  for (const edit of [{}, { check: { pack: 'core', kind: 'unknown', params: {} } }]) {
    const refused = await call('neo.todo.edit', { todoId: id, instruction: 'Work', target, ...edit }, false);
    assert(refused.reason.startsWith('place_required:'));
    assert.deepEqual(store.getTodo(id), before);
    assert.equal(sessions.get(id), null);
  }
  observed.admissionPreserved = true;
  store.openMatter({ id: 'ask-only', title: 'Historical association', sourcePlan: null, request: 'Keep stored fallback', sessionId: root, projectId: null, originMessageId: 'neo-track:ask-only', createdAt: 1 });
  db.prepare('UPDATE neo_matters SET repo = ? WHERE id = ?').run('github.com/synthetic/history', 'ask-only');
  const fresh = await call('neo.todo.add', { plan: false, after: [], askId: 'ask-only', title: 'Fresh non-repository work', check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'workspace', 'fresh.md') } } });
  assert.equal((db.prepare('SELECT repo FROM pack_coding_todos WHERE todo_id = ?').get(fresh.todo.id) as { repo: string | null }).repo, null);
  const old = store.addTodo('ask-only-stored', 'ask-only', { title: 'Stored ask-only work', doneWhen: 'Observed', check: null, instruction: null, named: null }, 1);
  const denied = await call('neo.todo.edit', { todoId: old.id, check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'workspace', 'misplaced.md') } } }, false);
  assert(denied.reason.startsWith('evidence_in_user_folder:'));
  assert.deepEqual(store.getTodo(old.id), old);
  observed.newDraftAndStoredEvidenceScopesPreserved = true;
  await transport.connect();
  const urls = ['stored', 'ask', 'check'].map((name) => `https://github.com/synthetic/${name}/pull/1`);
  db.prepare('UPDATE neo_todos SET report = ?, check_json = ?, named = ? WHERE id = ?').run(urls.join('\n'), JSON.stringify({ pack: 'coding', kind: 'pr_merged', params: { urls: [urls[2]] } }), JSON.stringify({ repository: 'synthetic/named' }), id);
  db.prepare('UPDATE pack_coding_todos SET repo=? WHERE todo_id=?').run('github.com/synthetic/stored',id);
  const resolveReference = (reference: string) => hub.request<{ accepted: boolean; pr?: { repository: string } }>('operation.invoke', { name: 'artifact.reference.resolve', input: { sourceMessageOrCard: { kind: 'todo', id }, reference, requestId: crypto.randomUUID() } });
  const stored = await resolveReference(urls[0]);
  assert(stored.accepted && stored.pr?.repository === 'github.com/synthetic/stored', JSON.stringify(stored));
  assert(!(await resolveReference(urls[1])).accepted);
  assert(!(await resolveReference(urls[2])).accepted);
  db.prepare('UPDATE pack_coding_todos SET repo = NULL WHERE todo_id = ?').run(id);
  const inherited = await resolveReference(urls[1]);
  assert(inherited.accepted && inherited.pr?.repository === 'github.com/synthetic/ask');
  db.prepare("UPDATE pack_coding_todos SET repo = '' WHERE todo_id = ?").run(id);
  assert(!(await resolveReference(urls[1])).accepted);
  observed.artifactStoredPrecedence = true;
  for (const repo of ['github.com/synthetic/stored', null, '']) {
    db.prepare('UPDATE pack_coding_todos SET repo = ? WHERE todo_id = ?').run(repo, id);
    const refusal = await call('work.start', { todoId: id, adapter: 'synthetic', title: 'Work', message: 'Work' }, false);
    assert.equal(refusal.reason, 'invalid_place');
    assert.equal(starts, 0);
  }
  db.prepare('UPDATE neo_matters SET repo = NULL WHERE id = ?').run('policy');
  db.prepare('UPDATE pack_coding_todos SET repo = NULL WHERE todo_id = ?').run(id);
  const local = await call('work.start', { todoId: id, adapter: 'synthetic', title: 'Work', message: 'Work' });
  assert.equal(local.value.place.folder, join(run, 'workspace'));
  assert.equal(starts, 1);
  observed.startStoredPrecedence = true;
  observed.verified = true;
} finally {
  await transport.close();
  hub.cleanup();
  await app.cleanup();
  observed.resourcesStopped = true;
  writeFileSync(join(run, 'evidence/repository-policy.json'), JSON.stringify(observed, null, 2));
}
