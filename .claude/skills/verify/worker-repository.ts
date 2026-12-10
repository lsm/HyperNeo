import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import { CodingTodoPrRepository, createCodingTodoPolicy } from '../../../packages/daemon/src/lib/neo/packs/coding/todo-prs.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { buildClaudeDesktopGroups } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { toFindQuery, FindWorkInputSchema } from '../../../packages/daemon/src/lib/drivers/find-operation.ts';
import { stampDaemon } from '../../../packages/daemon/src/lib/drivers/places.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), `#!/bin/sh
printf '%s\\n' "$*" >> "$(dirname "$0")/../evidence/gh.log"
for arg in "$@"; do
  if [ "$arg" = repos/example/old-name ]; then
    printf '%s\\n' '{"full_name":"example/repo"}'
    exit 0
  fi
done
exit 1
`, { mode: 0o700 });
const evidence: unknown[] = [];
let sends = 0;
const network = globalThis.fetch;
globalThis.fetch = (() => { throw new Error('External HTTP disabled'); }) as typeof fetch;
const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true }, verbose: false });
try {
  await app.spaceRuntimeService.ready();
  await waitForSdkBodyCopy(app.db.getDatabase());
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  const coding = createCodingTodoPolicy(new CodingTodoPrRepository(db));
  const sender = 'neo:30000000-0000-4000-8000-000000000001';
  const refs = ['same', 'other', 'unknown', 'renamed', 'lookup-failed'].map((name, i) => {
    const folder = join(run, name);
    mkdirSync(folder);
    execFileSync('git', ['init', '-q', folder]);
    const tree = execFileSync('git', ['-C', folder, 'mktree'], { input: '', encoding: 'utf8' }).trim();
    const commit = execFileSync('git', ['-C', folder, 'hash-object', '-t', 'commit', '-w', '--stdin'], {
      input: `tree ${tree}\nauthor Fixture <fixture@example.invalid> 1 +0000\ncommitter Fixture <fixture@example.invalid> 1 +0000\n\nSynthetic repository fixture\n`, encoding: 'utf8',
    }).trim();
    execFileSync('git', ['-C', folder, 'update-ref', 'HEAD', commit]);
    if (name !== 'unknown') execFileSync('git', ['-C', folder, 'remote', 'add', 'origin', name === 'same' ? 'git@github.com:EXAMPLE/REPO.git' : name === 'renamed' ? 'git@github.com:example/old-name.git' : name === 'lookup-failed' ? 'https://github.com/example/unreadable.git' : 'https://github.com/example/other.git']);
    const id = `30000000-0000-4000-8000-00000000000${i + 2}`;
    db.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,type,config,metadata) VALUES (?, 'Synthetic worker', ?, '2026-11-08T00:00:00Z', '2026-11-08T00:00:00Z', 'active', 'worker', '{}', '{}')").run(id, folder);
    return { adapter: 'hyperneo' as const, id };
  });
  db.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic Neo', ?, '2026-11-08T00:00:00Z', '2026-11-08T00:00:00Z', 'active', '{}', '{}')").run(sender, run);
  new NeoRepository(db).reserveBinding({ sessionId: sender, kind: 'neo', projectId: null });
  const todos = new NeoAskTodoRepository(db), sessions = new NeoTodoSessionRepository(db);
  todos.openMatter({ id: 'ask', sessionId: sender, projectId: null, originMessageId: 'neo-track:ask', title: 'Repository admission', sourcePlan: null, request: 'Use the correct repository', createdAt: 1 });
  const production = app.sessionManager.getOperationRegistry();
  const remoteRef = { adapter: 'claude-desktop', id: 'local_synthetic_worker', daemon: 'synthetic-remote-owner' };
  const remoteFolder = '/synthetic/remote-repository';
  const remoteRecords = Array.from({ length: 21 }, (_, index) => ({
    sessionId: index === 0 ? remoteRef.id : `local_recent_${index}`,
    cwd: remoteFolder,
    title: index === 0 ? 'Requested worker' : 'Recent worker',
    lastActivityAt: index + 1,
    isArchived: index > 0,
  }));
  let remoteRemotes = ['git@github.com:example/repo.git'];
  let remoteLookups = 0;
  const registry = createOperationRegistry(production.entries.map(op => {
    if (['work.send', 'work.start'].includes(op.name)) return { ...op, execute: async () => { sends++; throw new Error('Unexpected dispatch'); } };
    if (op.name === 'work.status') return { ...op, execute: async (input, caller) => {
      const { ref } = input as { ref: typeof remoteRef };
      if (ref.daemon !== remoteRef.daemon) return op.execute(input, caller);
      return { ok: true, value: { ref, title: 'Requested worker', status: 'done', lastActivityAt: 1, place: { machine: 'synthetic-remote', name: 'Remote repository', folder: remoteFolder } } };
    } };
    if (op.name === 'work.find') return { ...op, execute: async (input, caller) => {
      const query = FindWorkInputSchema.parse(input);
      if (!query.adapters?.includes(remoteRef.adapter)) return op.execute(input, caller);
      if (query.idPrefix === remoteRef.id) remoteLookups++;
      const groups = buildClaudeDesktopGroups(remoteRecords, [], toFindQuery(query), { machine: 'synthetic-remote' });
      return { places: stampDaemon(groups.map((group) => ({
        ...group,
        place: { ...group.place, remotes: remoteRemotes },
        work: group.work.map((work) => ({ ...work, place: { ...work.place, remotes: remoteRemotes } })),
      })), remoteRef.daemon), unreachable: [] };
    } };
    return op;
  }));
  app.sessionManager.setOperationRegistryProvider(() => registry);
  const handler = createOperationMcpHandler(() => registry, () => ({ sessionId: sender, role: 'neo' }));
  const call = async (name: string, input: unknown) => {
    const reply = await handler({ name, input: withTodoOperationWork(name, input) });
    assert(!reply.isError, reply.content[0].text);
    const result = JSON.parse(reply.content[0].text);
    evidence.push({ name, input, result });
    return result;
  };
  const check = { pack: 'coding', kind: 'pr_merged', params: { urls: ['https://github.com/example/repo/pull/1'] } };
  const dependency = await call('neo.todo.add', { askId: 'ask', title: 'Open prerequisite', plan: false, after: [], check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'synthetic-prerequisite' } } });
  assert.equal(dependency.ok, true, JSON.stringify(dependency));
  const add = (extra: object = {}) => call('neo.todo.add', { askId: 'ask', title: 'Synthetic todo', plan: false, after: [dependency.todo.id], check, ...extra });
  const refusal = (result: { ok: boolean; reason?: string }) => {
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.match(result.reason!, /^worker_repository_mismatch:/);
    assert.equal(sends, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_delivery_inputs').get().n, 0);
  };
  await call('work.status', { ref: refs[0] });
  assert.equal((await add({ instruction: 'Implement change', target: { verb: 'send', ref: refs[0] } })).ok, true);
  assert.equal((await add({ instruction: 'Renamed repository', target: { verb: 'send', ref: refs[3] } })).ok, true);
  assert.equal((await add({ check: { ...check, params: { urls: ['https://github.com/example/old-name/pull/1'] } }, instruction: 'Existing repository name', target: { verb: 'send', ref: refs[3] } })).ok, true);
  refusal(await add({ instruction: 'Unreadable repository', target: { verb: 'send', ref: refs[4] } }));
  for (const ref of refs.slice(1, 3)) {
    const before = todos.listTodos('ask').length;
    refusal(await add({ instruction: 'Implement change', target: { verb: 'send', ref } }));
    assert.equal(todos.listTodos('ask').length, before);
    const converted = await add({ check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'synthetic-question' } } });
    refusal(await call('neo.todo.edit', { todoId: converted.todo.id, check, instruction: 'Implement change', target: { verb: 'send', ref } }));
    assert.equal(sessions.get(converted.todo.id), null);
    assert.equal(todos.getTodo(converted.todo.id)!.check!.pack, 'core');
    const deferredAsk = `edited-${ref.id}`;
    todos.openMatter({ id: deferredAsk, sessionId: sender, projectId: null, originMessageId: `neo-track:${deferredAsk}`, title: 'Edited repository', sourcePlan: null, request: 'Introduce a coding check later', createdAt: 1 });
    const deferred = await call('neo.todo.add', { plan: false, after: [], askId: deferredAsk, title: 'Unassigned coding work', check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'synthetic-question' } } });
    assert.equal(coding.repository(todos.getTodo(deferred.todo.id)!, { ask: todos.getMatter(deferredAsk) }), null);
    assert.equal((await call('neo.todo.edit', { todoId: deferred.todo.id, check })).ok, true);
    assert.equal(coding.repository(todos.getTodo(deferred.todo.id)!, { ask: todos.getMatter(deferredAsk) }), 'github.com/example/repo');
    const deferredCount = todos.listTodos(deferredAsk).length;
    refusal(await call('neo.todo.add', { plan: false, after: [], askId: deferredAsk, title: 'Bound coding work', check, target: { verb: 'bind', ref } }));
    assert.equal(todos.listTodos(deferredAsk).length, deferredCount);
    sessions.bind(deferred.todo.id, ref, 1);
    todos.updateTodo(todos.getTodo(deferred.todo.id)!, { state: 'doing', startedAt: 1, approvedAt: 1 }, 1);
    refusal(await call('neo.todo.continue', { todoId: deferred.todo.id, message: 'Continue edited check' }));
    const pending = await add();
    assert.equal(pending.ok, true);
    refusal(await call('neo.todo.edit', { todoId: pending.todo.id, instruction: 'Implement change', target: { verb: 'send', ref } }));
    assert.equal(sessions.get(pending.todo.id), null);
    const pendingCount = todos.listTodos('ask').length;
    refusal(await add({ target: { verb: 'bind', ref } }));
    assert.equal(todos.listTodos('ask').length, pendingCount);
    sessions.bind(pending.todo.id, ref, 1);
    todos.updateTodo(todos.getTodo(pending.todo.id)!, { state: 'doing', startedAt: 1, approvedAt: 1 }, 1);
    refusal(await call('neo.todo.continue', { todoId: pending.todo.id, message: 'Continue change' }));
  }
  assert.equal((await add({ after: [], target: { verb: 'bind', ref: refs[0] } })).ok, true);
  assert.equal((await add({ check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'synthetic-question' } }, instruction: 'Non-coding task', target: { verb: 'send', ref: refs[1] } })).ok, true);
  const discovery = await call('work.find', { adapters: [remoteRef.adapter] });
  assert.deepEqual(discovery.places[0].work.map((work: { ref: unknown }) => work.ref), [remoteRef]);
  assert.deepEqual(discovery.places[0].work[0].place.remotes, remoteRemotes);
  const history = await call('work.find', { adapters: [remoteRef.adapter], idPrefix: remoteRef.id, includeClosed: true });
  assert.equal(history.places[0].work.length, 20);
  assert(!history.places[0].work.some((work: { ref: { id: string } }) => work.ref.id === remoteRef.id));
  assert.deepEqual(history.places[0].place.remotes, remoteRemotes);
  const remoteAdded = await add({ instruction: 'Remote coding task', target: { verb: 'send', ref: remoteRef } });
  assert.equal(remoteAdded.ok, true, JSON.stringify(remoteAdded));
  assert(remoteLookups > 0);
  for (const remotes of [['https://github.com/example/other.git'], []]) {
    remoteRemotes = remotes;
    const before = todos.listTodos('ask').length;
    const rejected = await add({ instruction: 'Remote coding task', target: { verb: 'send', ref: remoteRef } });
    refusal(rejected);
    assert.match(rejected.reason, remotes.length ? /is in github\.com\/example\/other;/ : /is in unknown;/);
    assert.equal(todos.listTodos('ask').length, before);
  }
  assert.equal(sends, 0);
  const requests = readFileSync(join(run, 'evidence/gh.log'), 'utf8').trim().split('\n').sort();
  evidence.push({ githubReads: requests.length, githubRequests: requests });
  console.log(`githubReads=${requests.length}`);
  evidence.push({ remoteLookups, sends, deliveryInputs: db.prepare('SELECT COUNT(*) AS n FROM work_delivery_inputs').get().n });
  console.log('remote: matching accepted=1; different refused=1; unknown refused=1');
  console.log(`PASS: same and renamed repositories accepted; failed lookup refused; other/unknown refused on add/edit/bind/continue; non-coding accepted; sends=${sends}; deliveryInputs=0`);
} finally {
  await app.cleanup();
  globalThis.fetch = network;
  writeFileSync(join(run, 'evidence/worker-repository.json'), JSON.stringify(evidence, null, 2));
}
