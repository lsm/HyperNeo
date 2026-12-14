import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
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
  const owner = 'neo:00000000-0000-4000-8000-000000000558';
  const timestamp = new Date().toISOString();
  db.prepare('INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(owner, owner, 'general', folder, timestamp, timestamp, 'active', '{}', '{}');
  new NeoRepository(db).reserveBinding({ sessionId: owner, kind: 'neo', projectId: null });
  store.openMatter({ id: 'ask', projectId: null, sessionId: owner, originMessageId: null, title: 'Regions', request: 'Pick a region', createdAt: 1 });
  const lane = store.addTodo('lane', 'ask', { approvedAt: 1, title: 'Lane', doneWhen: 'Region chosen', check: null, instruction: 'Ask before deploying', named: null }, 1);
  store.updateTodo(lane, { state: 'doing', startedAt: 2 }, 2);
  const sessions = new NeoTodoSessionRepository(db);
  const ref = { adapter: 'claude-desktop', id: 'doer' };
  sessions.create('lane', { verb: 'send', ref });
  db.prepare("UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = 'lane'").run(JSON.stringify(ref));
  db.prepare("INSERT INTO neo_todo_roles (todo_id, role, adapter, id, at) VALUES ('lane', 'do', 'claude-desktop', 'doer', 2)").run();

  const cli = resolve(import.meta.dirname, '../../../packages/cli/main.ts');
  const question = { todoId: 'lane', title: 'Choose a region', options: ['US', 'EU'], language: 'en' };
  const hyperneo = async (args: string[]) => {
    const child = Bun.spawn(
      ['bun', cli, 'send', owner, '--from', 'claude-desktop:doer', ...args, 'Please pick one.'],
      { env: process.env, stdout: 'pipe', stderr: 'pipe' }
    );
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    observed.push({ args, code, stdout, stderr });
    return { code, output: stdout + stderr };
  };

  const badTitle = await hyperneo(['--question', JSON.stringify({ ...question, title: 'x'.repeat(81) })]);
  assert.equal(badTitle.code, 1);
  assert.match(badTitle.output, /--question requires JSON/);
  assert.equal(sessions.readNudge('lane')?.workerQuestion, undefined);

  const badOptions = await hyperneo(['--question', JSON.stringify({ ...question, options: ['US'] })]);
  assert.equal(badOptions.code, 1);
  assert.equal(sessions.readNudge('lane')?.workerQuestion, undefined);

  const asked = await hyperneo(['--question', JSON.stringify(question)]);
  assert.equal(asked.code, 0, asked.output);
  assert.equal(JSON.parse(asked.output).kind, 'accepted', asked.output);
  assert.deepEqual(
    { kind: sessions.readNudge('lane')?.workerQuestion?.kind, title: sessions.readNudge('lane')?.workerQuestion?.title, options: sessions.readNudge('lane')?.workerQuestion?.options, language: sessions.readNudge('lane')?.workerQuestion?.language },
    { kind: 'question', title: 'Choose a region', options: ['US', 'EU'], language: 'en' }
  );

  const blockedQuestion = { ...question, title: 'Blocked on region', options: ['US-East', 'EU-West'] };
  const blocked = await hyperneo(['--kind', 'blocked', '--question', JSON.stringify(blockedQuestion)]);
  assert.equal(blocked.code, 0, blocked.output);
  assert.equal(sessions.readNudge('lane')?.workerQuestion?.kind, 'blocked');
  assert.equal(sessions.readNudge('lane')?.workerQuestion?.title, 'Blocked on region');

  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ observed, staged: sessions.readNudge('lane')?.workerQuestion }, null, 2));
  console.log('PASS: hyperneo send --question refused invalid JSON, staged a question report, and staged --kind blocked --question on the todo');
} catch (error) {
  observed.push({ error: String(error) });
  throw error;
} finally {
  await Promise.race([app.cleanup(), new Promise((done) => setTimeout(done, 10_000))]);
}
process.exit(process.exitCode ?? 0);
