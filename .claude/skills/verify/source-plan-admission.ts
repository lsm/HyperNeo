import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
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
const observed: Record<string, unknown>[] = [];
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const registry = app.sessionManager.getOperationRegistry();
  const owner = 'neo:00000000-0000-4000-8000-000000000558';
  const timestamp = new Date().toISOString();
  db.prepare('INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(owner, owner, 'general', folder, timestamp, timestamp, 'active', '{}', '{}');
  new NeoRepository(db).reserveBinding({ sessionId: owner, kind: 'neo', projectId: null });
  const neo = createOperationMcpHandler(() => registry, () => ({ sessionId: owner, role: 'neo' }));
  const call = async (step: string, name: string, input: Record<string, unknown>) => {
    const reply = await neo({ name, input });
    const text = reply.content[0].text;
    const value = reply.isError ? { error: text.slice(0, 200) } : JSON.parse(text);
    observed.push({ step, name, value: value.todo ? { ok: value.ok, todo: value.todo.id } : value });
    return value;
  };
  const check = { pack: 'core', kind: 'evidence', params: { path: join(run, 'result.txt') } };
  const add = (step: string, input: Record<string, unknown>) =>
    call(step, 'neo.todo.add', { plan: false, askId: 'ask', title: step, check, ...input });

  const unstated = await call('proposal without sourcePlan', 'neo.ask.propose', { title: 'Unstated', request: 'No source stated' });
  assert.match(unstated.error, /sourcePlan/);
  const proposed = await call('proposal with a source plan', 'neo.ask.propose', { title: 'Lanes', request: 'Carry out the plan', sourcePlan: 'https://example.test/plan' });
  const card = store.listQuestions(proposed.ask.id)[0]!.text;
  observed.push({ step: 'proposal card text', card });
  assert.equal(card, 'Carry out the plan\n\nSource plan: https://example.test/plan');
  const none = await call('proposal with no source plan', 'neo.ask.propose', { title: 'Chores', request: 'Tidy up', sourcePlan: null });
  assert.equal(store.listQuestions(none.ask.id)[0]!.text, 'Tidy up\n\nNo source plan.');

  store.openAsk({ id: 'ask', projectId: null, sessionId: owner, originMessageId: null, title: 'Approved lanes', request: 'Carry out the plan', sourcePlan: 'https://example.test/plan', createdAt: 1 });
  const draftless = await call('add without plan', 'neo.todo.add', { askId: 'ask', title: 'No plan', check, after: [] });
  assert.match(draftless.error, /plan/);
  assert.match((await add('lane before plan', { plan: false, after: [] })).reason, /^plan_todo_missing:/);
  const plan = (await add('plan todo', { plan: true, after: [] })).todo.id as string;
  assert.match((await add('lane not after plan', { plan: false, after: [] })).reason, /^plan_todo_missing:/);
  const lane = (await add('lane after plan', { plan: false, after: [plan] })).todo.id as string;
  await add('second lane after plan', { plan: false, after: [plan] });
  assert.match((await call('edit lane off the plan', 'neo.todo.edit', { todoId: lane, after: [] })).reason, /^plan_todo_missing:/);
  assert.match((await call('remove the plan', 'neo.todo.remove', { todoId: plan, reason: 'Not needed', dependents: 'continue' })).reason, /^plan_todo_missing:/);
  assert.match((await add('restate source plan', { plan: false, after: [plan], sourcePlan: null })).reason, /^source_plan_fixed:/);
  assert.deepEqual(store.getTodo(lane)!.dependsOn, [plan]);
  assert.equal(store.getTodo(plan)!.state, 'todo');
  console.log('PASS: card shows source plan; plan required; lanes refused unless after the plan on add, edit and removal; source plan fixed; refusals=6');
} catch (error) {
  observed.push({ error: String(error) });
  throw error;
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(observed, null, 2));
  await Promise.race([app.cleanup(), new Promise((done) => setTimeout(done, 10_000))]);
}
process.exit(process.exitCode ?? 0);
