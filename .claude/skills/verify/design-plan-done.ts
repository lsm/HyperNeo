process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { CodingPrLedgerRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-ledger.ts';
import { recordTodoRole } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['evidence', 'bin']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2), root = ${JSON.stringify(run)};
fs.appendFileSync(root+'/evidence/gh.log', JSON.stringify(args)+'\\n');
const url = args.find(x => x.startsWith('https://github.com/synthetic/design/pull/'));
if (args[0] !== 'pr' || args[1] !== 'view' || !url) process.exit(2);
if (url.endsWith('/4')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
const merged = !url.endsWith('/3') && !url.endsWith('/5');
const mergedAt = url.endsWith('/2') ? new Date().toISOString() : '2026-12-05T01:00:00Z';
process.stdout.write(JSON.stringify({ url, state: merged ? 'MERGED' : 'OPEN', headRefOid: 'a'.repeat(40),
  mergeCommit: merged ? { oid: 'b'.repeat(40) } : null, reviews: [], statusCheckRollup: [],
  createdAt: '2026-12-05T00:00:00Z', closedAt: merged ? mergedAt : null, mergedAt: merged ? mergedAt : null }));
`, { mode: 0o700 });
const network = globalThis.fetch;
globalThis.fetch = (() => { throw new Error('External HTTP disabled'); }) as typeof fetch;
const observed: Record<string, unknown> = {};
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
try {
  app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
  assert(app.server.port > 0 && app.server.port !== 8399);
  await app.jobProcessor.stop();
  await app.spaceRuntimeService.ready();
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const registry = app.sessionManager.getOperationRegistry();
  const owner = 'neo:00000000-0000-4000-8000-000000012513';
  const caller = { source: 'internal' as const, role: 'neo' as const, sessionId: owner };
  db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata)
    VALUES (?, 'Synthetic Neo', ?, '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z', 'active', '{"queryMode":"manual"}', '{}')`).run(owner, run);
  new NeoRepository(db).reserveBinding({ sessionId: owner, kind: 'neo', projectId: null });
  const human = { source: 'rpc' as const, principal: 'local', sessionId: owner };
  const call = async (name: string, input: object, actor: typeof caller | typeof human = caller) => {
    const outcome = await invokeOperation(registry, name, input, actor);
    assert(outcome.kind === 'completed', JSON.stringify(outcome));
    observed[`${Object.keys(observed).length} ${name}`] = { input, reply: outcome.value };
    return outcome.value as { ok: boolean; reason?: string; todo?: NeoTodo; question?: NeoQuestion };
  };
  const design = (id: string, pr: number) => {
    store.openMatter({ id, projectId: null, sessionId: owner, originMessageId: `neo-track:${id}`, title: id, sourcePlan: null, request: 'Design then build', createdAt: 1 });
    const todo = store.addTodo(id, id, {
      title: `Design ${id}`, doneWhen: 'Design PR merged', instruction: 'Write the design', named: null, plan: true,
      check: { pack: 'coding', kind: 'pr_merged', params: { urls: [`https://github.com/synthetic/design/pull/${pr}`] } },
    }, 1);
    db.prepare(`UPDATE neo_todos SET state='blocked', blocked_by='stalled', blocked_reason='its worker has been idle', started_at=1,
      remaining_json=? WHERE id=?`).run(JSON.stringify({ asked: { key: 'k', doer: 'claude-desktop:idle', at: 2, input: null } }), todo.id);
    return todo.id;
  };
  const build = (askId: string, after: string[]) => call('neo.todo.add', {
    askId, title: 'Build the design', instruction: 'Implement the merged design', plan: false, after,
    check: { pack: 'coding', kind: 'pr_merged', params: { repo: 'synthetic/design' } },
  });

  const merged = design('merged', 1);
  const done = await call('neo.todo.done', { todoId: merged, reason: 'Design PR merged' });
  assert(done.ok && done.todo?.state === 'done', `merged design closes: ${JSON.stringify(done)}`);
  const follow = await build('merged', [merged]);
  assert(follow.ok && follow.todo?.state === 'todo', `build follows the closed design: ${JSON.stringify(follow)}`);
  const read = await call('neo.matter.read', { matterId: 'merged' }, human) as unknown as { entry: { todos: { id: string; state: string }[] } };
  assert.deepEqual(Object.fromEntries(read.entry.todos.map((todo) => [todo.id, todo.state])), { [merged]: 'done', [follow.todo.id]: 'todo' });

  const open = design('open', 3);
  const early = await call('neo.todo.done', { todoId: open });
  assert(!early.ok && early.reason?.startsWith('plan_steps_missing'), `open design stays gated: ${JSON.stringify(early)}`);

  const stepped = design('stepped', 5);
  assert((await build('stepped', [stepped])).ok);
  const unchecked = await call('neo.todo.done', { todoId: stepped });
  assert(!unchecked.ok && unchecked.reason?.startsWith('plan_check_missing'), `steps still need the plan check: ${JSON.stringify(unchecked)}`);
  assert.match(unchecked.reason ?? '', /^plan_check_missing: Wait for the daemon to check the current steps\./);
  const mergedEarly = design('merged-early', 2);
  const dependent = await build('merged-early', [mergedEarly]);
  assert(dependent.ok && dependent.todo);
  db.prepare(`UPDATE neo_todos SET state='todo', started_at=NULL, remaining_json=NULL, blocked_by=NULL, blocked_reason=NULL,
    check_json='{"pack":"coding","kind":"pr_merged","params":{}}' WHERE id=?`).run(mergedEarly);
  const pinned = await call('neo.todo.edit', { todoId: mergedEarly, addUrls: ['https://github.com/synthetic/design/pull/2'] });
  assert(pinned.ok, `the unstarted plan can pin its merged PR: ${JSON.stringify(pinned)}`);
  const unapproved = await call('neo.todo.done', { todoId: mergedEarly });
  assert.match(unapproved.reason ?? '', /^plan_check_missing:/);
  const facts = store.planFacts(store.getTodo(mergedEarly)!);
  assert(facts.merged && facts.subject?.revision === 'a'.repeat(40));
  const verdict = { session: 'synthetic-checker', model: 'synthetic-model', stepIds: [dependent.todo.id], anotherModelUsable: true, subject: facts.subject };
  const recordVerdict = (outcome: 'fail' | 'pass') => db.prepare('UPDATE neo_todos SET plan_check_json = ? WHERE id = ?').run(JSON.stringify({ ...verdict, verdict: outcome }), mergedEarly);
  recordVerdict('fail');
  assert.match((await call('neo.todo.done', { todoId: mergedEarly })).reason ?? '', /^plan_check_missing:/);
  recordVerdict('pass');
  assert.match((await call('neo.todo.done', { todoId: mergedEarly })).reason ?? '', /^plan_signoff_missing:/);
  const signoff = await call('neo.question.ask', { askId: 'merged-early', kind: 'choice', todoId: mergedEarly, todos: [dependent.todo.id], signoff: true, text: 'Sign off on these steps?', options: ['Sign'] });
  assert(signoff.ok && signoff.question, JSON.stringify(signoff));
  const signed = await call('neo.question.answer', { questionId: signoff.question.id, answer: 'Sign' }, human);
  assert(signed.ok && signed.question?.answeredBy === 'button', JSON.stringify(signed));
  const combined = await call('neo.todo.edit', { todoId: mergedEarly, addUrls: ['https://github.com/synthetic/design/pull/5'], done: 'met', evidence: 'The first PR merged' });
  assert.match(combined.reason ?? '', /^plan_check_edit_with_done:/);
  assert.deepEqual(store.getTodo(mergedEarly)?.check?.params, { urls: ['https://github.com/synthetic/design/pull/2'] });
  const doer = { adapter: 'hyperneo' as const, id: 'synthetic-design-worker' };
  const mergeUrl = 'https://github.com/synthetic/design/pull/2';
  const ledger = new CodingPrLedgerRepository(db);
  const mergeAt = Date.now();
  const [merge] = ledger.daemonMerge({ kind: 'begin', url: mergeUrl, head: facts.subject.revision, actor: 'daemon:fixture', at: mergeAt });
  assert(merge);
  ledger.daemonMerge({ ...merge, kind: 'finish', commit: 'b'.repeat(40), at: mergeAt });
  recordTodoRole(db, mergedEarly, 'do', doer);
  new NeoTodoSessionRepository(db).bind(mergedEarly, doer, mergeAt);
  const service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  await service.todoRunner.checkNow([mergedEarly], (message, error) => { throw new Error(message, { cause: error }); });
  const recovered = store.getTodo(mergedEarly);
  assert.equal(recovered?.state, 'done', `the signed merge completes with a bound doer: ${JSON.stringify(recovered)}`);
  const raced = design('raced', 4);
  const racing = call('neo.todo.done', { todoId: raced });
  await new Promise((done) => setTimeout(done, 500));
  db.prepare('UPDATE neo_todos SET check_json = ? WHERE id = ?').run(
    JSON.stringify({ pack: 'coding', kind: 'pr_merged', params: { urls: ['https://github.com/synthetic/design/pull/3'] } }), raced
  );
  const stale = await racing;
  assert(!stale.ok && stale.reason?.startsWith('todo_changed'), `a check edited while judging refuses: ${JSON.stringify(stale)}`);
  assert.notEqual(store.getTodo(raced)?.state, 'done');
  const other = design('unrelated-url', 7);
  db.prepare(`UPDATE neo_todos SET state='todo', started_at=NULL, remaining_json=NULL, blocked_by=NULL, blocked_reason=NULL WHERE id=?`).run(other);
  const extra = await call('neo.todo.edit', { todoId: other, addUrls: ['https://github.com/synthetic/design/pull/6'] });
  assert.match(extra.reason ?? '', /^check_already_met:/);
  console.log('PASS: 2 merged designs closed, 7 unsafe completions and 1 unrelated URL refused; exit_code=0');
} catch (error) {
  observed.error = String(error);
  throw error;
} finally {
  await app?.cleanup();
  globalThis.fetch = network;
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(observed, null, 2));
}
