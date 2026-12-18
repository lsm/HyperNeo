import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  configureLogger,
  LogLevel,
  MessageHub,
  subscribeToStructuredLogs,
  WebSocketClientTransport,
} from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { QueryOptionsBuilder } from '../../../packages/daemon/src/lib/agent/query-options-builder.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { AnthropicProvider } from '../../../packages/daemon/src/lib/providers/anthropic-provider.ts';
import { setModelsCache } from '../../../packages/daemon/src/lib/model-service.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const cli = process.env.VERIFY_CLAUDE;
assert(cli, 'Set VERIFY_CLAUDE to the pinned native CLI');
process.env.CLAUDE_CONFIG_DIR = join(run, 'sdk');
process.env.TEST_SDK_SESSION_DIR = join(run, 'sdk');
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
const models = ['claude-opus-5-5', 'claude-sonnet-5-5'];
const calls: string[] = [];
const fixture = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  const path = request.url ?? '';
  calls.push(path.split('?')[0]);
  response.setHeader('content-type', 'application/json');
  if (path.split('?')[0] === '/v1/messages') {
    const input = JSON.parse(body) as { model: string; stream?: boolean };
    const message = {
      id: `msg_${randomUUID()}`,
      type: 'message',
      role: 'assistant',
      model: input.model,
      content: [{ type: 'text', text: 'OK' }],
      usage: { input_tokens: input.stream ? 190_000 : 10, output_tokens: 1 },
      stop_reason: 'end_turn',
    };
    if (!input.stream) return response.end(JSON.stringify(message));
    response.setHeader('content-type', 'text/event-stream');
    const event = (type: string, data: Record<string, unknown> = {}) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { ...message, content: [], stop_reason: null } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'OK' } });
    event('content_block_stop', { index: 0 });
    event('message_delta', {
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    });
    event('message_stop');
    response.end();
    return;
  }
  response.end(
    JSON.stringify(
      path.includes('count_tokens')
        ? { input_tokens: 1000 }
        : { data: models.map((id) => ({ id, max_input_tokens: 1_000_000 })), has_more: false }
    )
  );
});
await new Promise<void>((done) => fixture.listen(0, '127.0.0.1', done));
const endpoint = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const build = QueryOptionsBuilder.prototype.build;
QueryOptionsBuilder.prototype.build = async function (...args) {
  const options = await build.apply(this, args);
  return {
    ...options,
    pathToClaudeCodeExecutable: cli,
    sandbox: { enabled: false },
    spawnClaudeCodeProcess: (child) =>
      spawn(child.command, child.args, {
        cwd: child.cwd,
        env: { ...child.env, ANTHROPIC_BASE_URL: endpoint },
        stdio: ['pipe', 'pipe', 'pipe'],
        signal: child.signal,
      }),
  };
};
const startupLogs: string[] = [];
const decisions: string[] = [];
const unsubscribe = subscribeToStructuredLogs(({ message }) => {
  if (message.startsWith('Neo SDK startup auto-compact:')) startupLogs.push(message);
  if (message.startsWith('Neo context-budget decision:')) decisions.push(message);
});
const evidence: Record<string, unknown> = { startupLogs, decisions };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
try {
  app = await createDaemonApp({
    config: {
      ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
      disableWorktrees: true,
      disableGoalProcessing: true,
    },
    verbose: false,
  });
  configureLogger({ level: LogLevel.INFO });
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({
    createSocket: createLocalSocket,
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
  });
  hub.registerTransport(transport);
  await transport.initialize();
  const registry = await hub.request<{ servers: { id: string; enabled: boolean }[] }>(
    'mcp.registry.list',
    {}
  );
  for (const server of registry.servers)
    if (server.enabled)
      await hub.request('mcp.registry.setEnabled', { id: server.id, enabled: false });
  const params = {
    providerId: 'anthropic',
    displayName: 'Synthetic loopback',
    kind: 'built_in',
    authType: 'api_key',
    isEnabled: true,
    isDefault: true,
    sortOrder: 0,
  };
  const { providers } = await hub.request<{ providers: { id: string; providerId: string }[] }>('providers.list', {});
  const provider = providers.find((entry) => entry.providerId === 'anthropic');
  const credentials = { apiKey: 'sk-synthetic-loopback-only' };
  if (provider) await hub.request('providers.update', { id: provider.id, params, credentials });
  else await hub.request('providers.create', { params, credentials });
  setModelsCache(new Map([['global', new AnthropicProvider().convertSdkModels(
    models.map((model) => ({
      value: model.includes('sonnet') ? 'sonnet' : model,
      resolvedModel: model,
      displayName: model,
      description: '',
    }))
  )]]));
  const call = (name: string, input: unknown = {}) =>
    hub.request<Record<string, unknown>>('operation.invoke', { name, input });
  const [primary, fallback] = models.map((model) => ({ model, provider: 'anthropic', thinkingLevel: 'off' }));
  assert.equal((await call('neo.preferences.set', {
    ...primary,
    autoCompactPercent: 35,
    fallbacks: [fallback],
  })).ok, true);
  const sessionId = String((await call('neo.open')).sessionId);
  const live = await app.sessionManager.getSessionForControl(sessionId);
  assert(live);
  await live.ensureQueryStarted();
  const deadline = Date.now() + 15_000;
  while (!live.queryObject && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const opusUsage = await live.queryObject?.getContextUsage();
  evidence.opus = { model: opusUsage?.model, threshold: opusUsage?.autoCompactThreshold };
  assert.equal(opusUsage?.model, primary.model);
  assert.equal(opusUsage?.autoCompactThreshold, 350_000);
  assert.equal((await call('neo.message.send', {
    sessionId,
    requestId: randomUUID(),
    content: 'Synthetic Opus compaction threshold probe.',
  })).ok, true);
  const decision = (line: string) =>
    line.includes('model=claude-opus-5-5') &&
    line.includes('trigger=turn-end') &&
    line.includes('used=190000') &&
    line.includes('threshold=150000') &&
    line.includes('sdkThreshold=350000') &&
    line.includes('action=compact');
  const compacted = () => decisions.some((line) => line.includes('trigger=compact-boundary'));
  const decisionDeadline = Date.now() + 20_000;
  while ((!compacted() || live.getProcessingState().status !== 'idle') &&
    Date.now() < decisionDeadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  assert(compacted(), 'No compact boundary after the natural turn end');
  assert.equal(decisions.filter(decision).length, 1);
  assert.equal((await live.requestModelSwitch(fallback.model, fallback.provider)).success, true);
  const fallbackDeadline = Date.now() + 15_000;
  while (!live.queryObject && Date.now() < fallbackDeadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const usage = await live.queryObject?.getContextUsage();
  evidence.fallback = { model: usage?.model, threshold: usage?.autoCompactThreshold };
  assert.match(usage?.model ?? '', /sonnet/);
  assert.equal(usage?.autoCompactThreshold, 350_000);
  assert.equal(
    (await call('neo.preferences.set', {
      ...primary,
      autoCompactPercent: 35,
      fallbacks: [{ ...fallback, autoCompactPercent: 42 }],
    })).ok,
    true
  );
  const snapshot = await call('neo.snapshot');
  assert.equal(
    (snapshot.preferences as { fallbacks: { autoCompactPercent?: number }[] }).fallbacks[0]
      .autoCompactPercent,
    42
  );
  const previousQuery = live.queryObject;
  assert(previousQuery, 'the primary should have a running SDK before switching');
  assert.equal((await live.requestModelSwitch('sonnet', fallback.provider)).success, true);
  const switchDeadline = Date.now() + 20_000;
  while (!live.queryObject && Date.now() < switchDeadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const explicitQuery = live.queryObject;
  const explicit = await explicitQuery?.getContextUsage();
  evidence.explicit = { model: explicit?.model, threshold: explicit?.autoCompactThreshold };
  assert.match(explicit?.model ?? '', /sonnet/);
  assert.equal(explicit?.autoCompactThreshold, 420_000);
  assert.notEqual(explicitQuery, previousQuery);
  assert(startupLogs.some((line) => line.includes('opus') && line.includes('threshold=350000')));
  assert(startupLogs.some((line) => line.includes('sonnet') && line.includes('threshold=420000')));
  const restarted = await live.restart({
    skipTranscriptGuard: true,
    beforeStart: async () => {
      await live.stateManager.setProcessing('synthetic-pending-preference');
      assert.equal(
        (await call('neo.preferences.set', {
          ...fallback,
          autoCompactPercent: 55,
          fallbacks: [{ ...primary, autoCompactPercent: 42 }],
        })).ok,
        true
      );
    },
  });
  assert.equal(restarted.blocked, false);
  const restartDeadline = Date.now() + 20_000;
  while ((!live.queryObject || live.queryObject === explicitQuery) && Date.now() < restartDeadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const restartedQuery = live.queryObject;
  assert(restartedQuery && restartedQuery !== explicitQuery);
  assert.equal((await restartedQuery.getContextUsage?.())?.autoCompactThreshold, 550_000);
  await live.stateManager.setIdle({ suppressIdleCallback: true });
  assert.equal(live.getSessionData().config.autoCompactPercent, 42);
  assert.equal(live.getSessionData().metadata.pendingAutoCompactPercent, 55);
  assert.equal((await live.requestModelSwitch(primary.model, primary.provider)).success, true);
  const staleSwitchDeadline = Date.now() + 20_000;
  while (!live.queryObject && Date.now() < staleSwitchDeadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const afterPending = await live.queryObject?.getContextUsage();
  evidence.afterPending = { model: afterPending?.model, threshold: afterPending?.autoCompactThreshold };
  assert.match(afterPending?.model ?? '', /opus/);
  assert.equal(afterPending?.autoCompactThreshold, 420_000);
  evidence.passed = true;
} finally {
  await transport?.close();
  await app?.cleanup();
  QueryOptionsBuilder.prototype.build = build;
  unsubscribe();
  fixture.closeAllConnections();
  await new Promise<void>((done) => fixture.close(() => done()));
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/neo-active-model-compact.json'), JSON.stringify({ ...evidence, calls }, null, 2));
}
