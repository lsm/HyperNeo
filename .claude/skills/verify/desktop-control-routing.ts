import { approveStandaloneProposal } from './accepted-ask-fixtures.ts';
import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import assert from 'node:assert/strict';
import type { Session } from '../../../packages/shared/src/mod.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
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

const seen: string[] = [];
const mock = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  const path = new URL(request.url).pathname;
  if (path.endsWith('/models')) return Response.json({ data: [] });
  if (path.endsWith('/count_tokens')) return Response.json({ input_tokens: 20 });
  if (!path.endsWith('/messages')) return Response.json({});
  const body = await request.json() as { model: string; stream?: boolean; messages?: { role: string; content: unknown }[] };
  const input = body.messages?.findLast((message) => message.role === 'user');
  if (body.stream && input && JSON.stringify(input.content).includes('Desktop routing journey instruction:'))
    seen.push(body.model);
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

async function verifyRoutingDoesNotOverrideDesktopList() {
  await endpoint('other-route');
  await endpoint('desk-first');
  await endpoint('desk-second');
  const catalog = await hub.request<{
    models: { id: string; provider: string; desktopControlEligible: boolean }[];
  }>('models.list', { forceRefresh: true });
  const list = [
    { provider: 'custom:desk-first', model: 'desk-first', thinkingLevel: 'low' },
    { provider: 'custom:desk-second', model: 'desk-second', thinkingLevel: 'low' },
  ];
  await hub.request('settings.global.update', { updates: { desktopControlModels: list } });
  const routing = { pack: 'model-routing', scope: { kind: 'global', key: '' } };
  const routeLine = { harness: 'hyperneo', provider: 'custom:other-route', model: 'other-route', effort: 'medium' };
  const savedRoutes = await hub.request<{ ok: boolean }>('operation.invoke', {
    name: 'pack.preferences.set',
    input: { ...routing, key: 'routes', value: [{ kind: 'operate', lines: [routeLine] }] },
  });
  const savedRules = await hub.request<{ ok: boolean }>('operation.invoke', {
    name: 'pack.preferences.set',
    input: {
      ...routing,
      key: 'rules',
      value: [{ line: { harness: 'hyperneo', provider: 'custom:other-route', model: 'other-route' }, only: { kinds: ['operate'] } }],
    },
  });
  assert(savedRoutes.ok && savedRules.ok, JSON.stringify({ savedRoutes, savedRules }));

  const sql = app.db.getDatabase();
  const now = new Date().toISOString();
  const root = `neo:${crypto.randomUUID()}`;
  sql.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic Neo', ?, ?, ?, 'active', ?, '{}')")
    .run(root, run, now, now, JSON.stringify({ model: 'desk-second', provider: 'custom:desk-second' }));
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
      instruction: `Desktop routing journey instruction: ${title}.`,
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
  assert.deepEqual(eligible, [true, true]);

  const beforeList = seen.length;
  const routed = await desktopTodo('Follow the desktop list, not the saved route');
  assert(routed.ok && routed.todo, JSON.stringify(routed));
  const routedRef = await waitRef(routed.todo.id);
  assert(routedRef, JSON.stringify(ask.getTodo(routed.todo.id)));
  const routedWorker = (await app.sessionManager.getSessionAsync(routedRef.id))!.getSessionData();
  for (let i = 0; i < 300 && seen.length === beforeList; i++) await delay(100);
  const first = {
    template: routedWorker.metadata.workerTemplate,
    model: routedWorker.config.model,
    provider: routedWorker.config.provider,
    effort: routedWorker.config.thinkingLevel,
    blockedReason: ask.getTodo(routed.todo.id)?.blockedReason ?? null,
    modelRequests: seen.slice(beforeList),
  };
  assert.deepEqual(first, {
    template: 'worker.desktop',
    model: 'desk-first',
    provider: 'custom:desk-first',
    effort: 'low',
    blockedReason: null,
    modelRequests: ['desk-first'],
  });
  assert.equal(
    JSON.stringify(ask.getTodo(routed.todo.id)).includes('desktop_model_not_in_list'),
    false
  );
  console.log('desktop control routing skipped PASS model=desk-first');

  const beforePick = seen.length;
  const picked = await desktopTodo('Use the listed model the human picked', {
    model: 'desk-second',
    provider: 'custom:desk-second',
  });
  assert(picked.ok && picked.todo, JSON.stringify(picked));
  const pickedRef = await waitRef(picked.todo.id);
  assert(pickedRef, JSON.stringify(ask.getTodo(picked.todo.id)));
  const pickedWorker = (await app.sessionManager.getSessionAsync(pickedRef.id))!.getSessionData();
  for (let i = 0; i < 300 && seen.length === beforePick; i++) await delay(100);
  const second = {
    template: pickedWorker.metadata.workerTemplate,
    model: pickedWorker.config.model,
    provider: pickedWorker.config.provider,
    effort: pickedWorker.config.thinkingLevel,
    modelRequests: seen.slice(beforePick),
  };
  assert.deepEqual(second, {
    template: 'worker.desktop',
    model: 'desk-second',
    provider: 'custom:desk-second',
    effort: 'low',
    modelRequests: ['desk-second'],
  });
  console.log('desktop control explicit pick kept PASS model=desk-second');

  writeFileSync(join(run, 'evidence/desktop-control-routing.json'), JSON.stringify({
    desktopModels: list,
    routes: [{ kind: 'operate', lines: [routeLine] }],
    rules: [{ only: { kinds: ['operate'] } }],
    first,
    second,
  }, null, 2));
}

try {
  await app.jobProcessor.stop();
  await transport.connect();
  await verifyRoutingDoesNotOverrideDesktopList();
} finally {
  transport.disconnect?.();
  await app.cleanup?.();
  mock.stop(true);
}
process.exit(0);
