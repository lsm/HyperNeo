import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { todoWorkerReportTarget } from '../../../packages/daemon/src/lib/desktop/opt-in.ts';
import { createNeoService } from '../../../packages/daemon/src/lib/neo/packs/runtime.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { registerOperationMcpTools } from '../../../packages/daemon/src/lib/operations/mcp-server.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
for (const name of ['evidence', 'bin', 'project']) mkdirSync(join(run, name), { recursive: true });
const folder = join(run, 'project');
const first = 'https://github.com/synthetic/pinned/pull/1';
const second = 'https://github.com/synthetic/pinned/pull/2';
const merged = (number: number, state: string) =>
  writeFileSync(join(run, `pr-${number}.json`), JSON.stringify({ number, url: `https://github.com/synthetic/pinned/pull/${number}`, state, headRefOid: String(number).repeat(40), baseRefName: 'dev', mergeStateStatus: 'CLEAN', mergeCommit: state === 'MERGED' ? { oid: 'c'.repeat(40) } : null, reviews: [], statusCheckRollup: [] }));
merged(1, 'MERGED');
merged(2, 'OPEN');
writeFileSync(join(run, 'bin/gh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${run}/evidence/gh.log'\ncase "$*" in "pr view"*pull/1*|"pr view 1 "*) cat '${run}/pr-1.json' ;; "pr view"*pull/2*|"pr view 2 "*) cat '${run}/pr-2.json' ;; *) exit 1 ;; esac\n`, { mode: 0o700 });
const network = globalThis.fetch;
globalThis.fetch = (() => { throw new Error('External HTTP forbidden'); }) as typeof fetch;
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: folder }), disableWorktrees: true },
  verbose: false,
});
const observed: Record<string, unknown>[] = [];
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const registry = app.sessionManager.getOperationRegistry();
  const owner = 'neo:00000000-0000-4000-8000-000000000559';
  const now = new Date().toISOString();
  const session = db.prepare('INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)');
  for (const id of [owner, 'doer']) session.run(id, id, 'general', folder, now, now, 'active', '{}', '{}');
  new NeoRepository(db).reserveBinding({ sessionId: owner, kind: 'neo', projectId: null });
  store.openMatter({ id: 'ask', projectId: null, sessionId: owner, originMessageId: null, title: 'Ship', request: 'Ship it', createdAt: 1 });
  const todo = store.addTodo('lane', 'ask', { approvedAt: 1, title: 'Lane', doneWhen: 'synthetic/pinned#1 merged', check: { pack: 'coding', kind: 'pr_merged', params: { urls: [first] } }, instruction: 'Ship the change', named: null }, 1);
  store.updateTodo(todo, { state: 'doing', startedAt: 2 }, 2);
  const ref = { adapter: 'hyperneo', id: 'doer' };
  new NeoTodoSessionRepository(db).create('lane', { verb: 'send', ref });
  db.prepare("UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = 'lane'").run(JSON.stringify(ref));
  db.prepare("INSERT INTO neo_todo_roles (todo_id, role, adapter, id, at) VALUES ('lane', 'do', 'hyperneo', 'doer', 2)").run();

  const service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  const sweep = async (step: string) => {
    await service.todoRunner.refresh((message, error) => { throw new Error(`${message}: ${String(error)}`); });
    const current = store.getTodo('lane')!;
    const questions = (db.prepare("SELECT COUNT(*) AS n FROM work_delivery_inputs WHERE todo_id = 'lane'").get() as { n: number }).n;
    observed.push({ step, state: current.state, doneWhen: current.doneWhen, report: current.report, questions });
    return { todo: current, questions };
  };
  const asked = await sweep('the first pull request is merged');
  assert.equal(asked.questions, 1, 'the doer is asked what remains');

  const tools = new Map<string, (input: Record<string, unknown>) => Promise<{ content: { text: string }[] }>>();
  registerOperationMcpTools((name, _description, _schema, call) => tools.set(name, call as never), () => registry, () => ({ sessionId: 'doer', role: 'direct_task_worker' }), undefined, 'desktop', () => todoWorkerReportTarget(db, 'doer'));
  await new Promise((done) => setTimeout(done, 5));
  const sent = await tools.get('report')!({ kind: 'done', text: 'All of it is merged.', remaining: [] });
  assert.equal(sent.content[0].text, 'Report received.');

  const neo = createOperationMcpHandler(() => registry, () => ({ sessionId: owner, role: 'neo' }));
  const pinned = await neo({ name: 'neo.todo.edit', input: { todoId: 'lane', addUrls: [second] } });
  observed.push({ step: 'Neo adds the second link', reply: pinned.content[0].text });
  assert.equal(JSON.parse(pinned.content[0].text).ok, true, pinned.content[0].text);
  assert.match(store.getTodo('lane')!.doneWhen, /#2 merged$/);

  merged(2, 'MERGED');
  const closed = await sweep('the second pull request merges');
  assert.equal(closed.questions, 1, 'adding a link does not ask again');
  assert.equal(closed.todo.state, 'done');
  assert.equal(closed.todo.report, 'All of it is merged.');
  console.log('PASS: a link added after the done reply keeps the reply; the todo closes without a second question');
} catch (error) {
  observed.push({ error: String(error) });
  throw error;
} finally {
  globalThis.fetch = network;
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(observed, null, 2));
  await Promise.race([app.cleanup(), new Promise((done) => setTimeout(done, 10_000))]);
}
process.exit(process.exitCode ?? 0);
