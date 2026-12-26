import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoConversationAskRepository } from '../../../packages/daemon/src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createMockApiServer } from '../../../packages/daemon/tests/helpers/mock-api-server.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const folder = join(run, 'home/project');
for (const name of ['data', 'evidence']) mkdirSync(join(run, name), { recursive: true });
mkdirSync(folder, { recursive: true });
const evidence: unknown[] = [];
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert(!process.env[key]);
const mock = await createMockApiServer({ port: 0 });
await mock.start();
process.env.HYPERNEO_USE_DEV_PROXY = '1';
process.env.VERIFY_MOCK_PORT = String(mock.port);
assert(![8399, 8499].includes(mock.port));
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
assert(![8399, 8499].includes(app.server.port));
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket,
  url: `ws://127.0.0.1:${app.server.port}/ws`,
});
hub.registerTransport(transport);
try {
  await app.jobProcessor.stop();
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
  const registry = () => app.sessionManager.getOperationRegistry();
  const db = app.db.getDatabase();
  const neo = 'neo:20000000-0000-4000-8000-000000011937';
  db.prepare(
    "INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,type,config,metadata) VALUES (?, 'Synthetic Neo', ?, '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z', 'active', 'worker', '{}', '{}')"
  ).run(neo, run);
  new NeoRepository(db).reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });
  const requestId = '30000000-0000-4000-8000-000000011937';
  assert.ok(
    new NeoConversationAskRepository(db).append({
      conversationId: neo.slice(4),
      requestId,
      askOrigin: { sessionId: neo, messageId: requestId },
      content: `Start the synthetic work in ${folder}`,
    }).accepted
  );
  new NeoAskTodoRepository(db).openMatter({
    id: 'synthetic-ask',
    sessionId: neo,
    projectId: null,
    originMessageId: 'neo-track:synthetic-ask',
    title: 'Synthetic ask',
    sourcePlan: null, goal: false,
    request: 'Track work',
    createdAt: 1,
  });
  const caller = (role: string, sessionId: string) =>
    createOperationMcpHandler(registry, () => ({ sessionId, role }) as never);
  const mcp = async (who: string, role: string, sessionId: string, name: string, input: object) => {
    const reply = await caller(role, sessionId)({ name, input });
    assert.notEqual(reply.isError, true, JSON.stringify(reply));
    const value = JSON.parse(reply.content[0].text);
    evidence.push({ who, name, input, value });
    return value;
  };
  const asNeo = (name: string, input: object) => mcp('neo', 'neo', neo, name, input);
  const check = { pack: 'core', kind: 'evidence', params: { path: join(run, 'missing-proof') } };
  const plan = (await asNeo('neo.todo.add', withTodoOperationWork('neo.todo.add', {
    askId: 'synthetic-ask',
    title: 'Synthetic plan',
    instruction: 'Plan the synthetic work.',
    after: [],
    plan: true,
    check,
  }))).todo.id as string;
  await asNeo('neo.todo.add', withTodoOperationWork('neo.todo.add', {
    askId: 'synthetic-ask',
    title: 'Synthetic step',
    instruction: 'Implement the synthetic plan.',
    plan: false,
    after: [plan],
    check,
  }));
  const gate = (await asNeo('neo.todo.add', withTodoOperationWork('neo.todo.add', {
    askId: 'synthetic-ask',
    title: 'Synthetic gate',
    instruction: 'Produce the synthetic evidence.',
    plan: false,
    after: [],
    check,
  }))).todo.id as string;
  const place = { machine: hostname(), name: 'project', folder };
  const start = { adapter: 'hyperneo', place, title: 'Identity proof', message: 'Synthetic' };
  const workers = () =>
    (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE type = 'worker'").get() as { n: number })
      .n;
  const before = workers();
  const refused = (value: { ok: boolean; reason?: string; detail?: string }, missing: string) => {
    assert.deepEqual([value.ok, value.reason], [false, 'identity_required'], JSON.stringify(value));
    assert.match(String(value.detail), new RegExp(`missing: ${missing}\\)`));
  };

  const human = await hub.request<{ ok: boolean; reason?: string; detail?: string }>(
    'operation.invoke',
    { name: 'work.start', input: { ...start, model: 'claude-haiku-5-5' } }
  );
  evidence.push({ who: 'human rpc', name: 'work.start', value: human });
  refused(human, 'provider, effort');

  const agent = await mcp('agent', 'long_term_agent', 'synthetic-agent', 'work.start', {
    ...start,
    todoId: gate,
  });
  refused(agent, 'provider, model, effort');

  const planCheck = await asNeo('work.start', {
    ...start,
    todoId: plan,
    role: 'check',
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
  });
  refused(planCheck, 'effort');
  assert.equal(workers(), before, 'A refused start created a worker session');

  const full = await asNeo('work.start', {
    ...start,
    todoId: plan,
    role: 'check',
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
    effort: 'high',
  });
  assert.equal(full.ok, true, JSON.stringify(full));
  assert.equal(workers(), before + 1, 'The full-triple plan check did not create its worker');
  console.log(
    `PASS: human RPC, non-Neo MCP and Neo plan-check starts without the triple are refused identity_required with no worker session; the full-triple plan check starts ${full.value.ref.id} on ${full.value.model}.`
  );
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
  transport.disconnect?.();
  await Promise.race([app.cleanup(), new Promise((done) => setTimeout(done, 10_000))]);
  await mock.stop();
}
process.exit(process.exitCode ?? 0);
