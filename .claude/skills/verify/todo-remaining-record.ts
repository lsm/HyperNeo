import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert(!process.env[key]);
const folder = join(run, 'project');
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(folder);
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: folder }),
    disableWorktrees: true,
  },
  verbose: false,
});
const observed: Record<string, unknown> = {};
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const registry = app.sessionManager.getOperationRegistry();
  const owner = 'neo:00000000-0000-4000-8000-000000000556';
  const timestamp = new Date().toISOString();
  const session = db.prepare('INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)');
  for (const id of [owner, 'doer', 'stranger'])
    session.run(id, id, 'general', folder, timestamp, timestamp, 'active', '{}', '{}');
  new NeoRepository(db).reserveBinding({ sessionId: owner, kind: 'neo', projectId: null });
  store.openMatter({ id: 'ask', projectId: null, sessionId: owner, originMessageId: null, title: 'Lanes', request: 'Carry out the plan', createdAt: 1 });
  for (const id of ['lane', 'other'])
    store.addTodo(id, 'ask', { title: id, doneWhen: 'First PR merged', check: null, instruction: 'Ship the lane as several PRs', named: null }, 1);
  db.prepare("INSERT INTO neo_todo_roles (todo_id, role, adapter, id, at) VALUES ('lane', 'do', 'hyperneo', 'doer', 2), ('other', 'do', 'hyperneo', 'doer', 2)").run();
  const remaining = (id: string) =>
    (db.prepare('SELECT remaining_json AS json FROM neo_todos WHERE id = ?').get(id) as { json: string | null }).json;
  const send = (from: string, input: object) =>
    invokeOperation(registry, 'message.send', { to: owner, ...input }, { source: 'mcp', sessionId: from, role: 'direct_task_worker' });

  observed.wrongKind = await send('doer', { kind: 'blocked', text: 'Stuck', remaining: { todoId: 'lane', items: [] } });
  assert.equal((observed.wrongKind as { kind: string }).kind, 'failed', JSON.stringify(observed.wrongKind));
  observed.stranger = await send('stranger', { kind: 'done', text: 'Done', remaining: { todoId: 'lane', items: [] } });
  observed.afterStranger = remaining('lane');
  assert.equal(observed.afterStranger, null);
  observed.doer = await send('doer', { kind: 'done', text: 'First PR merged', remaining: { todoId: 'lane', items: ['next PR'] } });
  observed.afterDoer = { lane: remaining('lane'), other: remaining('other') };
  const lane = JSON.parse(remaining('lane') ?? 'null');
  assert.deepEqual({ session: lane.report.session, items: lane.report.items }, { session: 'doer', items: ['next PR'] });
  assert.equal(typeof lane.report.at, 'number');
  assert.equal(remaining('other'), null);
  console.log('PASS: wrong kind refused, stranger report dropped, doer report recorded on the named todo only; count=3');
} catch (error) {
  observed.error = String(error);
  throw error;
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(observed, null, 2));
  await Promise.race([app.cleanup(), new Promise((done) => setTimeout(done, 10_000))]);
}
process.exit(process.exitCode ?? 0);
