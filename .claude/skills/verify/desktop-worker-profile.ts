import { approveStandaloneProposal } from './accepted-ask-fixtures.ts';
import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import assert from 'node:assert/strict';
import type { Session } from '../../../packages/shared/src/mod.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { NEO_PACK_COMPUTER_USE_WORKER } from '../../../packages/prompts/src/mod.ts';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY']) assert(!process.env[name]);
mkdirSync(join(run, 'evidence'), { recursive: true });

const seen: { model: string; tools: string[]; system: string }[] = [];
const mock = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  const path = new URL(request.url).pathname;
  if (path.endsWith('/models')) return Response.json({ data: [] });
  if (path.endsWith('/count_tokens')) return Response.json({ input_tokens: 20 });
  if (!path.endsWith('/messages')) return Response.json({});
  const body = await request.json() as { model: string; stream?: boolean; messages?: { role: string; content: unknown }[]; tools?: { name: string }[]; system?: unknown };
  const input = body.messages?.findLast((message) => message.role === 'user');
  if (body.stream && input && JSON.stringify(input.content).includes('Desktop profile journey instruction:'))
    seen.push({ model: body.model, tools: (body.tools ?? []).map(({ name }) => name).sort(), system: JSON.stringify(body.system ?? '') });
  const usage = { input_tokens: 20, output_tokens: 5 };
  const message = { id: 'msg_route', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage };
  if (!body.stream) return Response.json(message);
  const event = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  return new Response([
    event('message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null } }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage }),
    event('message_stop', { type: 'message_stop' }),
  ].join(''), { headers: { 'content-type': 'text/event-stream' } });
} });

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
assert(![8399, 8499].includes(app.server.port));
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  createSocket: (url) => createLocalSocket(url),
});
hub.registerTransport(transport);
const endpoint = (id: string) => {
  const baseUrl = `http://127.0.0.1:${mock.port}`;
  return hub.request('providers.create', {
    params: {
      providerId: `custom:${id}`,
      displayName: id,
      kind: 'custom_endpoint',
      authType: 'none',
      isEnabled: true,
      baseUrl,
      customEndpointConfigJson: JSON.stringify({
        id, name: id, type: 'anthropic-messages', baseUrl, models: [{ id, name: id }],
      }),
    },
  });
};

async function verifyDesktopWorkerProfile() {
  await endpoint('desk-first');
  const catalog = await hub.request<{
    models: { id: string; provider: string; desktopControlEligible: boolean }[];
  }>('models.list', { forceRefresh: true });
  const list = [
    { provider: 'custom:desk-first', model: 'desk-first', thinkingLevel: 'low' },
  ];
  await hub.request('settings.global.update', { updates: { desktopControlModels: list } });
  const sql = app.db.getDatabase();
  const now = new Date().toISOString();
  const root = `neo:${crypto.randomUUID()}`;
  sql.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic Neo', ?, ?, ?, 'active', ?, '{}')")
    .run(root, run, now, now, JSON.stringify({ model: 'desk-first', provider: 'custom:desk-first' }));
  new NeoRepository(sql).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const neo = createOperationMcpHandler(app.sessionManager.getOperationRegistry(), () => ({ sessionId: root, role: 'neo' }));
  const fromNeo = async (name: string, input: Record<string, unknown>) =>
    JSON.parse((await neo({ name, input: withTodoOperationWork(name, input) })).content[0].text);
  app.jobProcessor.start();
  const ask = new NeoAskTodoRepository(sql);
  const repoFolder = join(run, 'repo');
  mkdirSync(repoFolder, { recursive: true });
  const place = { machine: hostname(), folder: repoFolder, name: 'repo' };
  const desktopTodo = async (title: string, identity: Record<string, string> | null = null) => {
    const opened = await fromNeo('neo.matter.propose', { title, sourcePlan: null, goal: false, request: `${title}?`, desktopApps: ['com.apple.calculator'] });
    const matter = await approveStandaloneProposal(ask, opened, (questionId) =>
      hub.request<{ ok: boolean }>('operation.invoke', {
        name: 'neo.question.answer', input: { questionId, answer: 'yes' },
      }));
    return fromNeo('neo.todo.add', {
      askId: matter.id,
      title,
      plan: false,
      after: [],
      instruction: `Desktop profile journey instruction: ${title}.`,
      named: { workKind: 'operate' },
      estimate: { steps: 1, by: 'neo' },
      desktopApps: ['com.apple.calculator'],
      check: { pack: 'coding', kind: 'issue_closed', params: { issue: 'synthetic/repo#1' } },
      target: { verb: 'start', adapter: 'hyperneo', place, ...(identity ?? {}) },
    });
  };
  const waitRef = async (todoId: string) => {
    const sessions = new NeoTodoSessionRepository(sql);
    for (let i = 0; i < 300; i++) {
      const ref = sessions.readRef(todoId);
      if (ref) return ref;
      await delay(100);
    }
    return null;
  };
  const eligible = list.map(({ model, provider }) =>
    catalog.models.find((entry) => entry.id === model && entry.provider === provider)?.desktopControlEligible
  );
  assert.deepEqual(eligible, [true]);

  const added = await desktopTodo('Start on the desktop worker profile');
  assert(added.ok && added.todo, JSON.stringify(added));
  const ref = await waitRef(added.todo.id);
  assert(ref, JSON.stringify(ask.getTodo(added.todo.id)));
  const worker = (await app.sessionManager.getSessionAsync(ref.id))!.getSessionData();
  for (let i = 0; i < 300 && seen.length === 0; i++) await delay(100);
  assert(seen.length > 0, 'the worker never reached the model');
  const sent = seen[0];
  const observed = {
    spaceTables: (sql.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name LIKE 'space\\_%' ESCAPE '\\'").get() as { n: number }).n,
    template: worker.metadata.workerTemplate,
    toolProfile: worker.config.toolProfile ?? worker.metadata.toolProfile ?? null,
    sdkToolsPreset: worker.config.sdkToolsPreset,
    settingSources: worker.config.settingSources,
    allowedTools: worker.config.allowedTools,
    disallowedTools: worker.config.disallowedTools,
    modelTools: sent.tools,
    desktopPromptSent: sent.system.includes(JSON.stringify(NEO_PACK_COMPUTER_USE_WORKER).slice(1, 200)),
  };
  writeFileSync(join(run, 'evidence/desktop-worker-profile.json'), JSON.stringify(observed, null, 2));
  assert.equal(observed.template, 'worker.desktop');
  assert.equal(observed.desktopPromptSent, true);
  assert(observed.modelTools.includes('mcp__desktop__report'), JSON.stringify(observed.modelTools));
  for (const name of ['Bash', 'Write', 'Edit', 'Read'])
    assert(!observed.modelTools.includes(name), `${name} reached the desktop worker`);
  assert.equal(observed.spaceTables === 0, process.env.HYPERNEO_SPACE === 'off', `space tables: ${observed.spaceTables}`);
  console.log(`desktop worker profile PASS tools=${observed.modelTools.length} spaceTables=${observed.spaceTables}`);
}

try {
  await app.jobProcessor.stop();
  await transport.connect();
  await verifyDesktopWorkerProfile();
} finally {
  transport.disconnect?.();
  await app.cleanup?.();
  mock.stop(true);
}
process.exit(0);
