import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { sdkMessageBodyAt } from '../../../packages/daemon/src/storage/repositories/sdk-message-body-read.ts';
import { hyperneoInputText } from '../../../packages/daemon/src/storage/repositories/hyperneo-work-detail-read.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createMockApiServer } from '../../../packages/daemon/tests/helpers/mock-api-server.ts';
import { seedHistoricalAsk } from './accepted-ask-fixtures.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) assert(!process.env[key]);
const folder = join(run, 'project');
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(folder, { recursive: true });
assert.equal(spawnSync('git', ['init', '-q', '--initial-branch=dev', folder]).status, 0);
const mock = await createMockApiServer({ port: 0 });
await mock.start();
process.env.HYPERNEO_USE_DEV_PROXY = '1';
process.env.VERIFY_MOCK_PORT = String(mock.port);
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: folder }), disableWorktrees: true },
  verbose: false,
});
const evidence: Record<string, unknown> = {};
let transport: WebSocketClientTransport | undefined;
try {
  assert(![8399, 8499].includes(app.server.port));
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws` });
  hub.registerTransport(transport);
  await transport.connect();
  await hub.request('providers.create', {
    params: { providerId: 'anthropic', displayName: 'Local mock', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 },
    credentials: { apiKey: 'sk-devproxy-test-key' },
  });
  await hub.request('models.list', { forceRefresh: true });
  const db = app.db.getDatabase();
  const neoId = 'neo:10000000-0000-4000-8000-000000013242';
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(neoId);
  const store = new NeoAskTodoRepository(db);
  const ask = seedHistoricalAsk(store, neoId, { title: 'Synthetic manual start', request: 'Prove a manual start binds its todo' });
  store.addTodo('manual-start', ask.id, { title: 'Build', doneWhen: 'Built', check: null, instruction: 'Build it.', named: null }, Date.now());
  const neo = { source: 'mcp' as const, role: 'neo' as const, sessionId: neoId };
  const registry = app.sessionManager.getOperationRegistry();
  const place = { machine: hostname(), folder, name: 'Synthetic' };
  const started = await invokeOperation(registry, 'work.start', { adapter: 'hyperneo', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium', place, title: 'Manual start', message: 'Synthetic first message', todoId: 'manual-start' }, neo);
  assert.equal(started.kind, 'completed', JSON.stringify(started));
  const result = (started as { value: Result<WorkStarted> }).value;
  assert(result.ok, JSON.stringify(result));
  const ref = result.value.ref;
  const todo = store.getTodo('manual-start')!;
  evidence.afterStart = { state: todo.state, startedAt: todo.startedAt, ref: new NeoTodoSessionRepository(db).readRef('manual-start') };
  const messages = () => (db.prepare(`SELECT ${sdkMessageBodyAt('m.rowid')} AS body FROM sdk_messages m WHERE session_id=? AND message_type='user' ORDER BY seq`).all(ref.id) as { body: string }[]).map((row) => hyperneoInputText(row.body));
  const until = async (condition: () => boolean, label: string) => {
    const deadline = Date.now() + 30000;
    while (!condition() && Date.now() < deadline) {
      db.prepare("UPDATE job_queue SET run_at = 0 WHERE queue = 'worker_input' AND status = 'pending'").run();
      await Bun.sleep(100);
    }
    evidence[label] = condition();
  };
  for (let i = 0; i < 300; i++) {
    const status = await invokeOperation(registry, 'work.status', { ref }, neo);
    evidence.workerStatus = status.kind === 'completed' ? status.value : status;
    if (JSON.stringify(evidence.workerStatus).includes('"status":"done"')) break;
    await Bun.sleep(100);
  }
  const sent = await invokeOperation(registry, 'work.send', { ref, todoId: 'manual-start', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium', message: 'Synthetic follow-up 13242' }, neo);
  evidence.send = sent.kind === 'completed' ? sent.value : sent;
  await until(() => messages().some((text) => text.includes('Synthetic follow-up 13242')), 'followUpReachedWorker');
  evidence.inputs = db.prepare("SELECT target, outcome IS NOT NULL AS settled FROM work_delivery_inputs WHERE todo_id = 'manual-start' ORDER BY accepted_at, rowid").all();
  writeFileSync(join(run, 'evidence/work-start-binds-todo.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify(evidence));
  assert.equal(todo.state, 'doing');
  assert.equal((evidence.afterStart as { ref: { id: string } | null }).ref?.id, ref.id);
  assert.equal(evidence.followUpReachedWorker, true);
  console.log('PASS work-start-binds-todo');
} finally {
  await transport?.close();
  await app.cleanup();
  await mock.stop();
}
process.exit(0);
