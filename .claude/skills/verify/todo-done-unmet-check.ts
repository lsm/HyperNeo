import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import { seedHistoricalAsk } from './accepted-ask-fixtures.ts';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { SettingsRepository } from '../../../packages/daemon/src/storage/repositories/settings-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'), { recursive: true });
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin', 'gh'));
chmodSync(join(run, 'bin', 'gh'), 0o700);
const prUrl = 'https://github.com/synthetic/proof/pull/1';
writeFileSync(join(run, 'pr.json'), JSON.stringify({
  url: prUrl, state: 'OPEN', headRefOid: 'a'.repeat(40), reviews: [], statusCheckRollup: [],
}));
const evidence: unknown[] = [];
const sender = 'neo:10000000-0000-4000-8000-000000000002';
const network = globalThis.fetch;
globalThis.fetch = (() => { throw new Error('External HTTP is disabled'); }) as typeof fetch;
const missing = join(run, 'wrong-worktree/result.txt');
const present = join(run, 'result.txt');
const ids = { pr: '', evidence: '', settled: '', legacy: '' };
try {
  for (const phase of ['initial', 'restart']) {
    const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
    try {
      await app.jobProcessor.stop();
      const db = app.db.getDatabase(), store = new NeoAskTodoRepository(db);
      const registry = app.sessionManager.getOperationRegistry();
      const handler = createOperationMcpHandler(() => registry, () => ({ sessionId: sender, role: 'neo' }));
      const invoke = async (name: string, input: unknown, expected = true) => {
        const reply = await handler({ name, input: withTodoOperationWork(name, input) });
        const result = JSON.parse(reply.content[0].text);
        evidence.push({ phase, name, input, result });
        assert.equal(reply.isError ?? false, false, JSON.stringify(result));
        if (name !== 'neo.snapshot') assert.equal(result.ok, expected, JSON.stringify(result));
        return result;
      };
      const start = (id: string) => store.updateTodo(store.getTodo(id)!, { startedAt: Date.now() }, Date.now());
      const blocked = (todo: { state: string; blockedBy: string | null; blockedReason: string | null; finishedAt: number | null }, reason: string) => {
        assert.equal(todo.state, 'blocked', JSON.stringify(todo));
        assert.equal(todo.blockedBy, 'check', JSON.stringify(todo));
        assert(todo.blockedReason?.startsWith(reason), JSON.stringify(todo));
        assert.equal(todo.finishedAt, null, JSON.stringify(todo));
      };
      if (phase === 'initial') {
        db.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic unmet check proof', '/tmp', '2026-10-28T00:00:00Z', '2026-10-28T00:00:00Z', 'active', '{}', '{}')").run(sender);
        new NeoRepository(db).reserveBinding({ sessionId: sender, kind: 'neo', projectId: null });
        new SettingsRepository(db).updateGlobalSettings({ language: 'en' });
        seedHistoricalAsk(store, sender, { title: 'Synthetic unmet check proof', sourcePlan: null, request: 'Mark work done before its check passes' });
        const opened = await invoke('neo.matter.propose', { title: 'Synthetic unmet check proof', sourcePlan: null, goal: false, request: 'Mark work done before its check passes', todos: [
          { plan: false, after: [], instruction: 'Produce and verify the named outcome.', title: 'Merge synthetic PR', check: { pack: 'coding', kind: 'pr_merged', params: { urls: [prUrl] } } },
        ] });
        ids.pr = opened.todos[0].id;
        seedHistoricalAsk(store, sender, { title: 'Synthetic local evidence proof', sourcePlan: null, request: 'Record the result' });
        const local = await invoke('neo.matter.propose', { title: 'Synthetic local evidence proof', sourcePlan: null, goal: false, request: 'Record the result', todos: [
          { plan: false, after: [], instruction: 'Produce and verify the named outcome.', title: 'Record result', check: { pack: 'core', kind: 'evidence', params: { path: missing } } },
        ] });
        ids.evidence = local.todos[0].id;
        start(ids.pr);
        start(ids.evidence);
        const beforeDone = store.getTodo(ids.pr);
        const unverified = await invoke('neo.todo.done', { todoId: ids.pr, reason: 'A local note claims the PR merged' }, false);
        assert.match(unverified.reason, /^check_unmet:/);
        assert.deepEqual(store.getTodo(ids.pr), beforeDone);
        const closed = await invoke('neo.todo.edit', { todoId: ids.pr, done: 'met', evidence: 'Neo believes it merged' });
        blocked(closed.todo, 'check_unmet:');
        const ticked = await invoke('neo.todo.edit', { todoId: ids.pr, done: 'met', evidence: 'Neo believes it merged' });
        blocked(ticked.todo, 'check_unmet:');
        const wrong = await invoke('neo.todo.edit', { todoId: ids.evidence, done: 'met', evidence: 'Result written elsewhere' });
        blocked(wrong.todo, 'check_unmet:');
        seedHistoricalAsk(store, sender, { title: 'Human drops unfinished work', sourcePlan: null, request: 'Settle with an unmet check' });
        const terminal = await invoke('neo.matter.propose', { title: 'Human drops unfinished work', sourcePlan: null, goal: false, request: 'Settle with an unmet check', todos: [{ plan: false, after: [], instruction: 'Produce and verify the named outcome.', title: 'Unverified terminal step', check: { pack: 'core', kind: 'evidence', params: { path: missing } } }] });
        ids.settled = terminal.todos[0].id;
        start(ids.settled);
        blocked((await invoke('neo.todo.edit', { todoId: ids.settled, done: 'met', evidence: 'Verification outstanding' })).todo, 'check_unmet:');
        const before = store.getTodo(ids.settled);
        const refused = await invoke('neo.matter.settle', { matterId: terminal.matter.id, status: 'done', outcome: 'Too soon' }, false);
        assert(refused.reason.startsWith('todos_unfinished:'));
        assert.deepEqual(store.getTodo(ids.settled), before);
        assert.equal(store.getMatter(terminal.matter.id)?.status, 'open');
        await invoke('neo.matter.settle', { matterId: terminal.matter.id, status: 'dropped', outcome: 'Human abandoned the work' });
        seedHistoricalAsk(store, sender, { title: 'Legacy unexplained removal', sourcePlan: null, request: 'Abandon unexplained legacy work' });
        const legacy = await invoke('neo.matter.propose', { title: 'Legacy unexplained removal', sourcePlan: null, goal: false, request: 'Abandon unexplained legacy work', todos: [{ plan: false, after: [], instruction: 'Produce and verify the named outcome.', title: 'Previously removed step', check: { pack: 'core', kind: 'evidence', params: { path: missing } } }] });
        ids.legacy = legacy.todos[0].id;
        store.updateTodo(store.getTodo(ids.legacy)!, { state: 'removed', reason: null }, Date.now());
        const removed = await invoke('neo.todo.remove', { todoId: ids.legacy, reason: 'Cannot amend an already removed row' }, false);
        assert(removed.reason.startsWith('todo_removed:'));
        const unexplained = await invoke('neo.matter.settle', { matterId: legacy.matter.id, status: 'done', outcome: 'Not verified' }, false);
        assert(unexplained.reason.startsWith('todos_unfinished:') && unexplained.reason.includes('settle dropped'));
        assert.equal(store.getMatter(legacy.matter.id)?.status, 'open');
        const removable = { plan: false, after: [], instruction: 'Produce and verify the named outcome.', title: 'Removed and re-added', check: { pack: 'core', kind: 'evidence', params: { path: missing } } };
        const removals: string[] = [];
        for (let attempt = 0; attempt < 3; attempt++) {
          const added = await invoke('neo.todo.add', { askId: local.matter.id, ...removable });
          if (attempt > 0) {
            assert.match(added.records[0], new RegExp(`^todo_readded: same title and check as ${attempt} `));
            for (const prior of removals) assert(added.records[0].includes(prior));
          }
          if (attempt === 2) break;
          const reason = 'The request was withdrawn';
          const removed = await invoke('neo.todo.remove', { todoId: added.todo.id, reason });
          assert.equal(removed.todo.state, 'removed');
          assert.equal(removed.todo.reason, reason);
          removals.push(removed.todo.id);
        }
        await invoke('neo.matter.settle', { matterId: legacy.matter.id, status: 'dropped', outcome: 'Human abandoned unexplained legacy work' });
      }
      for (const id of [ids.settled, ids.legacy]) {
        assert.equal(store.getTodo(id)?.state, 'removed');
        const ended = await invoke('neo.matter.read', { matterId: store.getTodo(id)!.askId });
        assert.equal(ended.entry.matter.status, 'dropped');
        assert.equal(ended.entry.doneCount, 0);
      }
      assert.equal(store.getTodo(ids.legacy)?.reason, null);
      const service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
      const sweep = (id: string) => service.todoRunner.checkNow([id], (message, error) => { throw new Error(message, { cause: error }); });
      await sweep(ids.pr);
      await sweep(ids.evidence);
      blocked(store.getTodo(ids.pr)!, 'check_unmet:');
      blocked(store.getTodo(ids.evidence)!, 'check_unmet:');
      const read = JSON.stringify(await invoke('neo.snapshot', {}));
      assert(read.includes('Waiting for its result'), read);
      assert(!read.includes('Blocked: check_unmet:'), read);
      assert(!JSON.stringify(await invoke('neo.snapshot', {})).includes('"doneCount":1'));
      if (phase === 'restart') {
        writeFileSync(present, 'Synthetic result');
        const fixed = await invoke('neo.todo.edit', { todoId: ids.evidence, check: { pack: 'core', kind: 'evidence', params: { path: present } } });
        evidence.push({ phase, fixedState: fixed.todo.state });
        await sweep(ids.evidence);
        assert.equal(store.getTodo(ids.evidence)?.state, 'done', JSON.stringify(store.getTodo(ids.evidence)));
        assert.equal(store.getTodo(ids.evidence)?.blockedBy, null);
        blocked(store.getTodo(ids.pr)!, 'check_unmet:');
        evidence.push({ phase, final: store.listTodos(store.getTodo(ids.pr)!.askId) });
      }
    } finally { await app.cleanup(); }
  }
  console.log('PASS: MCP refuses unverified completion, preserves blocked outcomes across restart, records removal reasons and counts repeat additions.');
} finally { globalThis.fetch = network; writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2)); }
