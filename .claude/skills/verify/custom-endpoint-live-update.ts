import assert from 'node:assert/strict';
import { spyOn } from 'bun:test';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import * as anthropicBridge from '../../../packages/daemon/src/lib/providers/anthropic-messages-bridge/server.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/registry.ts';
import { createHttpWsServer } from '../../../packages/daemon/src/lib/runtime-server/index.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const workspace = join(run, 'workspace');
mkdirSync(workspace);
mkdirSync(join(run, 'evidence'));
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));

type Turn = 'before' | 'after';
const failRefresh = process.argv.includes('--fail-refresh');
const removeModel = process.argv.includes('--remove-model');
const type = process.argv.includes('--ollama')
  ? 'ollama-native'
  : process.argv.includes('--chat')
    ? 'openai-chat'
    : 'anthropic-messages';
assert(!failRefresh || (type === 'anthropic-messages' && !removeModel));
const calls: { server: Turn; turn: Turn; correctKey: boolean }[] = [];
const markers = { before: 'initial model turn', after: 'follow-up model turn' };
const syntheticKey = (turn: Turn) => 'synthetic-loopback-' + turn;
const serve = (server: Turn) =>
  createHttpWsServer({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/v1/models') return Response.json({ data: [{ id: 'fixture' }] });
      if (pathname.endsWith('/count_tokens')) return Response.json({ input_tokens: 20 });
      const isOllama = type === 'ollama-native';
      const isChat = type === 'openai-chat';
      if (pathname !== (isOllama ? '/api/chat' : isChat ? '/chat/completions' : '/v1/messages'))
        return new Response('Unknown route', { status: 404 });
      const { model, messages } = (await request.json()) as { model: string; messages: unknown };
      const content = JSON.stringify(messages);
      const turn = Object.keys(markers)
        .reverse()
        .find((key): key is Turn => content.includes(markers[key as Turn]));
      const correctKey = isOllama || isChat
        ? request.headers.get('authorization') === `Bearer ${syntheticKey(server)}`
        : request.headers.get('x-api-key') === syntheticKey(server);
      if (turn) calls.push({ server, turn, correctKey });
      if (!correctKey) return Response.json({ error: { message: 'Wrong fixture key' } }, { status: 401 });
      const reply = `reply from ${server}`;
      if (isOllama)
        return new Response(
          JSON.stringify({ message: { role: 'assistant', content: reply }, done: true }) + '\n',
          { headers: { 'content-type': 'application/x-ndjson' } }
        );
      if (isChat) {
        const chunk = { choices: [{ index: 0, delta: { content: reply }, finish_reason: 'stop' }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      const usage = { input_tokens: 20, output_tokens: 1 };
      const events = [
        { type: 'message_start', message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
        { type: 'message_stop' },
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });

const before = await serve('before');
const after = await serve('after');
const evidence: Record<string, unknown> = { type, calls, passed: false };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
try {
  app = await createDaemonApp({
    config: {
      ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: workspace }),
      disableWorktrees: true,
    },
    verbose: false,
  });
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({
    createSocket: createLocalSocket,
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
  });
  hub.registerTransport(transport);
  await transport.initialize();
  const registry = await hub.request<{ servers: { id: string; enabled: boolean }[] }>('mcp.registry.list', {});
  for (const server of registry.servers)
    if (server.enabled) await hub.request('mcp.registry.setEnabled', { id: server.id, enabled: false });
  const endpoint = {
    id: 'loopback-fixture',
    type,
    name: 'Loopback fixture',
    models: [{ id: 'fixture' }],
  };
  await hub.request('customEndpoints.add', {
    endpoint: { ...endpoint, baseUrl: `http://127.0.0.1:${before.port}`, apiKey: syntheticKey('before') },
  });
  const openSession = (model: string) => hub.request<{ sessionId: string }>('session.create', {
    workspacePath: workspace,
    title: 'Live custom endpoint update',
    config: { provider: 'custom:loopback-fixture', model, thinkingLevel: 'off' },
  });
  const send = async (sessionId: string, turn: Turn) => {
    await hub.request('message.send', { sessionId, content: markers[turn] });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const { sdkMessages } = await hub.request<{ sdkMessages: { type: string; result?: string }[] }>('message.sdkMessages', { sessionId });
      if (sdkMessages.some((message) => message.type === 'result' && message.result === `reply from ${turn}`)) {
        assert(calls.some((call) => call.turn === turn && call.server === turn && call.correctKey));
        return;
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.fail(`Missing reply from ${turn} (${calls.length} prompt requests reached the model servers)`);
  };
  const { sessionId } = await openSession('fixture');
  await send(sessionId, 'before');
  const model = removeModel ? 'replacement' : 'fixture';
  const oldBridge = getProviderRegistry()
    .get('custom:loopback-fixture')
    ?.buildSdkConfig('fixture').envVars.ANTHROPIC_BASE_URL;
  assert(oldBridge);
  const health = `${oldBridge}/health`;
  assert.equal(await (await fetch(health)).text(), 'ok');
  await hub.request('customEndpoints.update', {
    endpoint: {
      ...endpoint,
      models: [{ id: model }],
      baseUrl: `http://127.0.0.1:${after.port}`,
      apiKey: syntheticKey('after'),
    },
  });
  evidence.updated = true;
  if (removeModel) {
    const response = await fetch(health).catch(() => null);
    evidence.oldBridgeReachable = response !== null;
    await response?.body?.cancel();
    assert.equal(evidence.oldBridgeReachable, false, 'Removed model still has a listening bridge');
  }
  if (failRefresh) {
    let injectedFailures = 0;
    const refresh = spyOn(anthropicBridge, 'createAnthropicMessagesBridgeServer')
      .mockImplementationOnce(async () => {
        injectedFailures++;
        throw new Error('Synthetic transient bridge refresh failure');
      });
    try {
      const response = await fetch(health).catch(() => null);
      evidence.refreshFailureStatus = response?.status;
      assert.equal(response?.status, 502, 'The refresh must surface a retryable HTTP error');
      await response?.body?.cancel();
    } finally {
      refresh.mockRestore();
    }
    evidence.injectedRefreshFailures = injectedFailures;
    assert.equal(injectedFailures, 1);
  }
  const followUp = removeModel ? await openSession(model) : { sessionId };
  await send(followUp.sessionId, 'after');
  assert(calls.every(({ server, turn }) => server === turn));
  evidence.passed = true;
  console.log(removeModel
    ? `PASS: removed model listener closed and its replacement answered (${calls.length} upstream prompt requests)`
    : `PASS: same session received both replies with the current address and key (${calls.length} upstream prompt requests)`);
} catch (error) {
  evidence.error = String(error);
  throw error;
} finally {
  await transport?.close();
  await app?.cleanup();
  before.stop(true);
  after.stop(true);
  writeFileSync(join(run, 'evidence/custom-endpoint-live-update.json'), JSON.stringify(evidence, null, 2));
}
