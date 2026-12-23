import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { registerOperationMcpTools } from '../../../packages/daemon/src/lib/operations/mcp-server.ts';
import { todoWorkerReportTarget } from '../../../packages/daemon/src/lib/desktop/opt-in.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert(!process.env[key]);
const folder = join(run, 'project');
const result = join(run, 'result.txt');
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(folder);
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: folder }),
    disableWorktrees: true,
  },
  verbose: false,
});
const observed: Record<string, unknown>[] = [];
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const registry = app.sessionManager.getOperationRegistry();
  const owner = 'neo:00000000-0000-4000-8000-000000000557';
  const timestamp = new Date().toISOString();
  const session = db.prepare('INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)');
  for (const id of [owner, 'doer'])
    session.run(id, id, 'general', folder, timestamp, timestamp, 'active', '{}', '{}');
  new NeoRepository(db).reserveBinding({ sessionId: owner, kind: 'neo', projectId: null });
  store.openMatter({ id: 'ask', projectId: null, sessionId: owner, originMessageId: null, title: 'Lanes', request: 'Carry out the plan', createdAt: 1 });
  const lane = store.addTodo('lane', 'ask', { approvedAt: 1, title: 'Lane', doneWhen: 'First PR merged', check: { pack: 'core', kind: 'evidence', params: { path: result } }, instruction: 'Ship the lane as several PRs', named: null }, 1);
  store.updateTodo(lane, { state: 'doing', startedAt: 2 }, 2);
  const ref = { adapter: 'hyperneo', id: 'doer' };
  new NeoTodoSessionRepository(db).create('lane', { verb: 'send', ref });
  db.prepare("UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = 'lane'").run(JSON.stringify(ref));
  db.prepare("INSERT INTO neo_todo_roles (todo_id, role, adapter, id, at) VALUES ('lane', 'do', 'hyperneo', 'doer', 2)").run();
  writeFileSync(result, 'First PR merged\n');

  const neo = createOperationMcpHandler(() => registry, () => ({ sessionId: owner, role: 'neo' }));
  const edit = async (step: string) => {
    const reply = await neo({ name: 'neo.todo.edit', input: { todoId: 'lane', done: 'met', evidence: 'PR merged' } });
    const value = JSON.parse(reply.content[0].text);
    const todo = store.getTodo('lane')!;
    const remaining = JSON.parse((db.prepare("SELECT remaining_json AS json FROM neo_todos WHERE id = 'lane'").get() as { json: string | null }).json ?? 'null');
    const inputs = db.prepare("SELECT id, message, outcome FROM work_delivery_inputs WHERE todo_id = 'lane' ORDER BY rowid").all() as { id: string; message: string; outcome: string | null }[];
    observed.push({ step, value, state: todo.state, blockedReason: todo.blockedReason, remaining, inputs: inputs.map(({ id, message, outcome }) => ({ id, message: message.slice(0, 120), outcome })) });
    return { value, todo, remaining, inputs };
  };
  const tools = new Map<string, (input: Record<string, unknown>) => Promise<{ content: { text: string }[] }>>();
  registerOperationMcpTools(
    (name, _description, _schema, call) => tools.set(name, call as never),
    () => registry,
    () => ({ sessionId: 'doer', role: 'direct_task_worker' }),
    undefined,
    'desktop',
    () => todoWorkerReportTarget(db, 'doer')
  );
  const answer = async (items: string[], text = 'Report') => {
    await new Promise((done) => setTimeout(done, 5));
    const sent = await tools.get('report')!({ kind: 'done', text, remaining: items });
    assert.equal(sent.content[0].text, 'Report received.');
    await new Promise((done) => setTimeout(done, 5));
  };

  const first = await edit('check passed, doer not asked yet');
  assert.match(first.value.reason, /^remaining_unreported:/);
  assert.equal(first.todo.state, 'doing');
  assert.equal(first.inputs.length, 1);
  assert.match(first.inputs[0].message, /Your check passed/);
  assert.match(first.inputs[0].message, /what you did, what came of it with exact numbers/);
  assert.match(first.inputs[0].message, /Ship the lane as several PRs/);
  assert.equal(first.remaining.asked.input, first.inputs[0].id);

  db.prepare('UPDATE work_delivery_inputs SET outcome = ? WHERE id = ?').run(JSON.stringify({ failure: 'session gone' }), first.inputs[0].id);
  const unsent = await edit('the queued question failed');
  assert.match(unsent.value.reason, /^remaining_unreported:/);
  assert.equal(unsent.todo.state, 'blocked');
  assert.match(unsent.todo.blockedReason ?? '', /^remaining_unsent:/);
  assert.equal(unsent.remaining.asked, undefined);

  const resent = await edit('the next check asks again');
  assert.equal(resent.inputs.length, 2);
  assert.match(resent.inputs[1].message, /Your check passed/);
  assert.equal(resent.remaining.asked.input, resent.inputs[1].id);

  await answer(['next PR']);
  const more = await edit('doer says work remains');
  assert.match(more.value.reason, /^remaining_unreported:/);
  assert.equal(more.inputs.length, 3);
  assert.match(more.inputs[2].message, /Continue with: next PR/);
  assert.notEqual(more.todo.state, 'done');

  await answer([], 'Merged 2 PRs; coverage went from 60% to 62%.');
  store.updateTodo(store.getTodo('lane')!, { report: 'No response requested.' }, Date.now());
  const done = await edit('doer says nothing remains');
  assert.equal(done.value.ok, true, JSON.stringify(done.value));
  assert.equal(done.todo.state, 'done');
  const read = JSON.parse((await neo({ name: 'neo.todo.read', input: { todoId: 'lane' } })).content[0].text);
  assert.equal(read.todo.report, 'Merged 2 PRs; coverage went from 60% to 62%.');
  assert.equal(done.inputs.length, 3);
  console.log('PASS: asked on check, unsent blocked then re-asked, continue on items, done on [] with the result kept; questions=3');
} catch (error) {
  observed.push({ error: String(error) });
  throw error;
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(observed, null, 2));
  await Promise.race([app.cleanup(), new Promise((done) => setTimeout(done, 10_000))]);
}
process.exit(process.exitCode ?? 0);
