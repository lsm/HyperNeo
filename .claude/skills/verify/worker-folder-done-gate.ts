import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { WorkRef } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoConversationAskRepository } from '../../../packages/daemon/src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { recordTodoRole } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { createMockApiServer } from '../../../packages/daemon/tests/helpers/mock-api-server.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert(!process.env[key]);
const project = join(run, 'home/project');
const plain = join(run, 'home/plain');
for (const folder of [project, plain, join(run, 'data'), join(run, 'evidence')])
  mkdirSync(folder, { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'ignore' });
git('init', '-q', '-b', 'dev');
git('config', 'user.name', 'Proof');
git('config', 'user.email', 'proof@example.invalid');
writeFileSync(join(project, '.gitignore'), 'dist/\n');
writeFileSync(join(project, 'code.txt'), 'base\n');
git('add', '.');
git('commit', '-q', '-m', 'base');

const mock = await createMockApiServer({ port: 0 });
await mock.start();
process.env.HYPERNEO_USE_DEV_PROXY = '1';
process.env.VERIFY_MOCK_PORT = String(mock.port);
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
const evidence: Record<string, unknown> = {};
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket,
  url: `ws://127.0.0.1:${app.server.port}/ws`,
});
hub.registerTransport(transport);
try {
  assert(![8399, 8499].includes(app.server.port));
  await app.spaceRuntimeService.ready();
  await transport.connect();
  await hub.request('providers.create', {
    params: {
      providerId: 'anthropic',
      displayName: 'Local mock',
      kind: 'built_in',
      authType: 'api_key',
      isEnabled: true,
      isDefault: true,
      sortOrder: 0,
    },
    credentials: { apiKey: 'sk-devproxy-test-key' },
  });
  await hub.request('models.list', { forceRefresh: true });
  const db = app.db.getDatabase();
  const neo = 'neo:20000000-0000-4000-8000-000000012664';
  db.prepare(
    `INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,type,config,metadata)
     VALUES (?, 'Synthetic Neo', ?, '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z', 'active', 'worker', '{"queryMode":"manual"}', '{}')`
  ).run(neo, run);
  new NeoRepository(db).reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });
  const requestId = '30000000-0000-4000-8000-000000012664';
  assert.ok(
    new NeoConversationAskRepository(db).append({
      conversationId: neo.slice(4),
      requestId,
      askOrigin: { sessionId: neo, messageId: requestId },
      content: `Do the synthetic work in ${project} and ${plain}`,
    }).accepted
  );
  const todos = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  todos.openMatter({
    id: 'folder-proof',
    sessionId: neo,
    projectId: null,
    originMessageId: null,
    title: 'Folder proof',
    sourcePlan: null, goal: false,
    request: 'Prove the folder gate',
    createdAt: 1,
  });
  const invoke = async (name: string, input: object) => {
    const outcome = await invokeOperation(app.sessionManager.getOperationRegistry(), name, input, {
      source: 'internal',
      role: 'neo',
      sessionId: neo,
    });
    assert(outcome.kind === 'completed', JSON.stringify(outcome));
    return outcome.value;
  };
  const start = async (id: string, folder: string, proof?: string) => {
    todos.addTodo(
      id,
      'folder-proof',
      {
        title: `Synthetic ${id}`,
        doneWhen: 'The proof file exists',
        instruction: 'Synthetic',
        named: null,
        check: proof ? { pack: 'core', kind: 'evidence', params: { path: proof } } : null,
      },
      Date.now()
    );
    const started = (await invoke('work.start', {
      adapter: 'hyperneo',
      place: { machine: hostname(), name: 'project', folder },
      title: `Synthetic ${id}`,
      message: 'Synthetic',
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      effort: 'low',
    })) as { ok: boolean; value: { ref: WorkRef; checkout?: string } };
    assert(started.ok, JSON.stringify(started));
    const { ref, checkout } = started.value;
    sessions.bind(id, ref, Date.now());
    todos.updateTodo(todos.getTodo(id)!, { state: 'doing', startedAt: Date.now() }, Date.now());
    return { ref, checkout };
  };
  const brief = (id: string) => {
    const { state, blockedBy, blockedReason } = todos.getTodo(id)!;
    return { state, blockedBy, blockedReason };
  };
  const until = async (what: string, ready: () => boolean) => {
    const deadline = Date.now() + 60_000;
    while (!ready()) {
      assert(Date.now() < deadline, `${what}: ${JSON.stringify([...new Set(todos.listTodos('folder-proof').map((todo) => brief(todo.id)))])}`);
      db.prepare(
        "UPDATE job_queue SET run_at = ? WHERE queue = 'neo.work.driver.refresh' AND status = 'pending'"
      ).run(Date.now());
      await new Promise((done) => setTimeout(done, 250));
    }
  };
  const told = (ref: WorkRef) =>
    (
      db
        .prepare("SELECT COUNT(*) AS n FROM work_delivery_inputs WHERE message LIKE '%is not done yet%' AND target LIKE ?")
        .get(`%${ref.id}%`) as { n: number }
    ).n;

  const proof = join(run, 'home/proof.txt');
  const checked = await start('checked', project, proof);
  assert(checked.checkout && checked.checkout !== project && existsSync(checked.checkout));
  evidence.clean = await invoke('work.folder.status', { ref: checked.ref });
  assert.deepEqual(evidence.clean, { ok: true, value: { state: 'clean' } });
  writeFileSync(join(checked.checkout, 'code.txt'), 'edited\n');
  writeFileSync(join(checked.checkout, 'notes.txt'), 'scratch');
  mkdirSync(join(checked.checkout, 'dist'));
  writeFileSync(join(checked.checkout, 'dist/out.js'), 'built');
  writeFileSync(proof, 'done');
  await until('checked todo blocks', () => todos.getTodo('checked')!.blockedBy === 'worktree');
  evidence.checkedBlocked = brief('checked');
  for (const file of ['code.txt', 'notes.txt', 'dist/'])
    assert(todos.getTodo('checked')!.blockedReason?.includes(file), file);
  await until('the worker is told', () => told(checked.ref) > 0);
  execFileSync('git', ['checkout', '--', 'code.txt'], { cwd: checked.checkout });
  rmSync(join(checked.checkout, 'notes.txt'));
  rmSync(join(checked.checkout, 'dist'), { recursive: true });
  await until('checked todo finishes', () => todos.getTodo('checked')!.state === 'done');
  evidence.checkedDone = brief('checked');
  evidence.checkedTold = told(checked.ref);
  assert.equal(evidence.checkedTold, 1);

  const closed = await start('closed', project);
  recordTodoRole(db, 'closed', 'do', closed.ref);
  writeFileSync(join(closed.checkout!, 'left.log'), 'left');
  await invoke('neo.todo.done', { todoId: 'closed', reason: 'Synthetic result observed' });
  evidence.closedBlocked = brief('closed');
  assert.equal(todos.getTodo('closed')!.blockedReason, 'worktree_dirty: 1 file left: left.log');
  assert.equal(told(closed.ref), 1);
  rmSync(join(closed.checkout!, 'left.log'));
  await until('closed todo finishes', () => todos.getTodo('closed')!.state === 'done');
  evidence.closedDone = { ...brief('closed'), evidence: todos.getTodo('closed')!.evidence };
  assert.equal(todos.getTodo('closed')!.evidence, 'Synthetic result observed');
  evidence.closedAsked = (
    db
      .prepare("SELECT COUNT(*) AS n FROM work_delivery_inputs WHERE message LIKE 'Your check passed%'")
      .get() as { n: number }
  ).n;
  assert.equal(evidence.closedAsked, 0);

  const shared = await start('shared', plain);
  assert.equal(shared.checkout, undefined);
  writeFileSync(join(plain, 'human.txt'), 'human work');
  const earlier = await start('earlier', project);
  writeFileSync(join(earlier.checkout!, 'left.log'), 'left');
  db.prepare('UPDATE work_started_sessions SET checkout = NULL WHERE id = ?').run(earlier.ref.id);
  for (const id of ['shared', 'earlier']) {
    await invoke('neo.todo.done', { todoId: id, reason: 'Synthetic result observed' });
    evidence[id] = brief(id);
    assert.equal(todos.getTodo(id)!.state, 'done');
  }
  assert(existsSync(join(plain, 'human.txt')) && existsSync(join(project, 'code.txt')));
  console.log(
    'PASS: leftovers blocked both todos and told each worker once; cleaning finished them; a shared folder and an earlier worker were not gated.'
  );
} finally {
  writeFileSync(join(run, 'evidence/worker-folder-done-gate.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
  await mock.stop();
}
