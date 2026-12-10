import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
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
  for (const id of [owner])
    session.run(id, id, 'general', folder, timestamp, timestamp, 'active', '{}', '{}');
  new NeoRepository(db).reserveBinding({ sessionId: owner, kind: 'neo', projectId: null });
  store.openMatter({ id: 'ask', projectId: null, sessionId: owner, originMessageId: null, title: 'Lanes', request: 'Carry out the plan', createdAt: 1 });
  const lane = store.addTodo('lane', 'ask', { approvedAt: 1, title: 'Lane', doneWhen: 'First PR merged', check: { pack: 'core', kind: 'evidence', params: { path: result } }, instruction: 'Ship the lane as several PRs', named: null }, 1);
  store.updateTodo(lane, { state: 'doing', startedAt: 2 }, 2);
  const ref = { adapter: 'claude-desktop', id: 'doer' };
  new NeoTodoSessionRepository(db).create('lane', { verb: 'send', ref });
  db.prepare("UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = 'lane'").run(JSON.stringify(ref));
  db.prepare("INSERT INTO neo_todo_roles (todo_id, role, adapter, id, at) VALUES ('lane', 'do', 'claude-desktop', 'doer', 2)").run();
  writeFileSync(result, 'First PR merged\n');

  const neo = createOperationMcpHandler(() => registry, () => ({ sessionId: owner, role: 'neo' }));
  const edit = async (step: string) => {
    const reply = await neo({ name: 'neo.todo.edit', input: { todoId: 'lane', done: 'met', evidence: 'PR merged' } });
    const value = JSON.parse(reply.content[0].text);
    const todo = store.getTodo('lane')!;
    const inputs = db.prepare("SELECT message, outcome FROM work_delivery_inputs WHERE todo_id = 'lane' ORDER BY rowid").all() as { message: string; outcome: string | null }[];
    observed.push({ step, value, state: todo.state, blockedReason: todo.blockedReason, inputs });
    return { value, todo, inputs };
  };
  const hyperneo = async (json: string) => {
    await new Promise((done) => setTimeout(done, 5));
    const child = Bun.spawn(
      ['bun', resolve(import.meta.dirname, '../../../packages/cli/main.ts'), 'send', owner, '--from', 'claude-desktop:doer', '--remaining', json, 'Report'],
      { env: process.env, stdout: 'pipe', stderr: 'pipe' }
    );
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    observed.push({ step: `hyperneo send --remaining ${json}`, code, stdout, stderr });
    await new Promise((done) => setTimeout(done, 5));
    return { code, output: stdout + stderr };
  };

  const asked = await edit('check passed, doer not asked yet');
  assert.match(asked.value.reason, /^remaining_unreported:/);
  assert.equal(asked.inputs.length, 1);
  const command = asked.inputs[0].message.match(/hyperneo send <Neo id> --remaining '(\{.*?\})'/);
  assert(command, asked.inputs[0].message);
  assert.doesNotMatch(asked.inputs[0].message, /message\.send kind done and remaining/);

  const invalid = await hyperneo('{"todoId":"lane"}');
  assert.equal(invalid.code, 1);
  assert.match(invalid.output, /items/);
  const garbled = await hyperneo('items: []');
  assert.equal(garbled.code, 1);
  assert.match(garbled.output, /--remaining requires JSON/);
  assert.equal((await edit('invalid answers record nothing')).todo.state, 'doing');

  assert.match(asked.inputs[0].message, /apostrophe in items as \\u0027/);
  const cli = resolve(import.meta.dirname, '../../../packages/cli/main.ts');
  const quoted = String.raw`{"todoId":"lane","items":["don\u0027t skip the docs"]}`;
  await new Promise((done) => setTimeout(done, 5));
  const shell = Bun.spawn(
    ['/bin/sh', '-c', `bun '${cli}' send '${owner}' --from claude-desktop:doer --remaining '${quoted}' Report`],
    { env: process.env, stdout: 'pipe', stderr: 'pipe' }
  );
  assert.equal(await shell.exited, 0, await new Response(shell.stderr).text());
  await new Promise((done) => setTimeout(done, 5));
  const more = await edit('doer reports an item with an apostrophe through a shell');
  assert.match(more.inputs.at(-1)!.message, /Continue with: don't skip the docs/);

  const sent = await hyperneo(command[1]);
  assert.equal(sent.code, 0, sent.output);
  const done = await edit('doer ran the asked command');
  assert.equal(done.value.ok, true, JSON.stringify(done.value));
  assert.equal(done.todo.state, 'done');
  console.log('PASS: command doer asked for hyperneo send --remaining; invalid values refused; the asked command closed the todo');
} catch (error) {
  observed.push({ error: String(error) });
  throw error;
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(observed, null, 2));
  await Promise.race([app.cleanup(), new Promise((done) => setTimeout(done, 10_000))]);
}
process.exit(process.exitCode ?? 0);
