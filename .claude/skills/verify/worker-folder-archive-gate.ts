import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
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
git('init', '-q', '--bare', join(run, 'home/origin.git'));
git('remote', 'add', 'origin', join(run, 'home/origin.git'));
git('push', '-q', 'origin', 'dev');

const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const { port } = probe.address() as AddressInfo;
probe.close();
await once(probe, 'close');
const mock = await createMockApiServer({ port });
await mock.start();
process.env.HYPERNEO_USE_DEV_PROXY = '1';
process.env.VERIFY_MOCK_PORT = String(port);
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
  const neo = 'neo:20000000-0000-4000-8000-000000012990';
  db.prepare(
    `INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,type,config,metadata)
     VALUES (?, 'Synthetic Neo', ?, '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z', 'active', 'worker', '{"queryMode":"manual"}', '{}')`
  ).run(neo, run);
  new NeoRepository(db).reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });
  const requestId = '30000000-0000-4000-8000-000000012990';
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
    request: 'Prove the archive check',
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
  const session = (ref: WorkRef) => app.sessionManager.getSessionFromDB(ref.id)?.status;
  const until = async (what: string, ready: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 180_000;
    while (!(await ready())) {
      const pending = db
        .prepare(
          `SELECT key AS name, value_json AS state FROM pack_facts WHERE key LIKE 'release%'
           UNION ALL SELECT queue || ':' || status, json_array(error, payload) FROM job_queue WHERE queue = 'worker_input'
           UNION ALL SELECT 'session', json_array(id, status, processing_state, last_active_at) FROM sessions
           UNION ALL SELECT 'input', json_array(target, outcome, substr(message, 1, 160)) FROM work_delivery_inputs`
        )
        .all();
      assert(Date.now() < deadline, `${what}: ${JSON.stringify(pending)}`);
      db.prepare(
        "UPDATE job_queue SET run_at = ? WHERE queue = 'neo.work.driver.refresh' AND status = 'pending'"
      ).run(Date.now());
      db.run(
        "UPDATE pack_facts SET value_json = json_set(value_json, '$.at', json_extract(value_json, '$.since')) WHERE key = 'release_pending'"
      );
      await new Promise((done) => setTimeout(done, 250));
    }
  };
  const idle = (ref: WorkRef) =>
    until('the worker is idle', async () => {
      const status = (await invoke('work.status', { ref })) as { value?: { status?: string } };
      return !['running', 'queued'].includes(status.value?.status ?? 'running');
    });
  const asked = (ref: WorkRef) =>
    db
      .prepare(
        "SELECT message, outcome FROM work_delivery_inputs WHERE message LIKE '%cannot be archived yet%' AND target LIKE ?"
      )
      .all(`%${ref.id}%`) as { message: string; outcome: string | null }[];
  const wakes = (todoId: string) =>
    (
      db
        .prepare(
          "SELECT payload FROM job_queue WHERE queue IN ('mailbox', 'neo_notes') AND payload LIKE '%cannot be archived yet%'"
        )
        .all() as { payload: string }[]
    ).filter(({ payload }) => payload.includes(`(${todoId})`)).length;
  const pending = (todoId: string) =>
    JSON.parse(
      (
        db
          .prepare("SELECT value_json FROM pack_facts WHERE todo_id = ? AND key = 'release_pending'")
          .get(todoId) as { value_json: string }
      ).value_json
    ) as { at: number; code: string };
  const human = (name: string, input: object) =>
    hub.request<Record<string, unknown>>('operation.invoke', { name, input });
  const settle = (id: string, state: 'done' | 'removed') =>
    todos.updateTodo(todos.getTodo(id)!, { state, finishedAt: Date.now() }, Date.now());

  const direct = await start('direct', project);
  await idle(direct.ref);
  const checkout = direct.checkout!;
  writeFileSync(join(checkout, 'code.txt'), 'edited\n');
  writeFileSync(join(checkout, 'notes.txt'), 'scratch');
  mkdirSync(join(checkout, 'dist'));
  writeFileSync(join(checkout, 'dist/out.js'), 'built');
  todos.updateTodo(todos.getTodo('direct')!, { state: 'blocked', blockedBy: 'failure' }, Date.now());
  evidence.humanRefused = await human('neo.session.archive', { ref: direct.ref });
  evidence.neoRefused = await invokeOperation(
    app.sessionManager.getOperationRegistry(),
    'neo.session.archive',
    { ref: direct.ref },
    { source: 'mcp', role: 'neo', sessionId: neo }
  );
  for (const refused of [evidence.humanRefused, evidence.neoRefused])
    for (const part of ['worker_folder_dirty', '3 files left', 'code.txt', 'notes.txt', 'dist/'])
      assert(JSON.stringify(refused).includes(part), JSON.stringify(refused));
  assert.equal(session(direct.ref), 'active');

  settle('direct', 'removed');
  await until('the worker is asked', () => asked(direct.ref).some(({ outcome }) => !!outcome));
  await until('Neo is woken', () => wakes('direct') > 0);
  evidence.request = asked(direct.ref);
  assert(asked(direct.ref)[0].message.includes('notes.txt'));
  assert(!asked(direct.ref)[0].outcome!.includes('failure'), asked(direct.ref)[0].outcome!);
  for (let retry = 0; retry < 2; retry++) {
    const before = Date.now();
    await until('the release retries', () => {
      const now = pending('direct');
      return now.at > before && now.code === 'worker_folder_dirty';
    });
  }
  evidence.pending = pending('direct');
  assert.equal(asked(direct.ref).length, 1);
  assert.equal(wakes('direct'), 1);
  assert.equal(session(direct.ref), 'active');
  assert(existsSync(join(checkout, 'notes.txt')));
  execFileSync('git', ['checkout', '--', 'code.txt'], { cwd: checkout });
  rmSync(join(checkout, 'notes.txt'));
  rmSync(join(checkout, 'dist'), { recursive: true });
  await until('the clean worker is archived', () => session(direct.ref) === 'archived');
  evidence.afterClean = { session: session(direct.ref), folder: existsSync(checkout) };

  const shared = await start('shared', plain);
  await idle(shared.ref);
  writeFileSync(join(plain, 'human.txt'), 'human work');
  settle('shared', 'done');
  await until('the shared-folder worker is archived', () => session(shared.ref) === 'archived');
  assert(existsSync(join(plain, 'human.txt')));
  assert.equal(asked(shared.ref).length, 0);

  const own = await start('own', project);
  await idle(own.ref);
  writeFileSync(join(own.checkout!, 'draft.txt'), 'draft');
  evidence.archivedInApp = await hub.request('session.archive', { sessionId: own.ref.id });
  assert.equal(session(own.ref), 'archived', JSON.stringify(evidence.archivedInApp));
  settle('own', 'done');
  await until('Neo hears about the archived worker', () => wakes('own') === 1);
  assert.equal(asked(own.ref).length, 0);
  db.prepare('UPDATE neo_todo_sessions SET target = ? WHERE todo_id = ?').run(
    JSON.stringify({
      verb: 'start',
      adapter: 'hyperneo',
      place: { machine: hostname(), folder: project },
    }),
    'own'
  );
  evidence.sweep = await human('work.cleanup.sweep', {});
  assert(
    JSON.stringify(evidence.sweep).includes('worker_folder_dirty: 1 file left: draft.txt'),
    JSON.stringify(evidence.sweep)
  );
  assert(existsSync(join(own.checkout!, 'draft.txt')));
  console.log(
    'PASS: a dirty folder refused the human, Neo and the release with its file list; the worker and Neo heard once; cleaning archived it; a shared folder passed; the sweep listed a worker archived in its own app.'
  );
} finally {
  writeFileSync(join(run, 'evidence/worker-folder-archive-gate.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
  await mock.stop();
}
