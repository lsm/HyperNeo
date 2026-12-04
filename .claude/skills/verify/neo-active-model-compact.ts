import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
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
const models = ['claude-opus-5-5', 'claude-sonnet-5-5'];
const calls: string[] = [];
const fixture = createServer((request, response) => {
  request.resume();
  const path = request.url ?? '';
  calls.push(path.split('?')[0]);
  response.setHeader('content-type', 'application/json');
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
const evidence: Record<string, unknown> = {};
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
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({
    createSocket: createLocalSocket,
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
  });
  hub.registerTransport(transport);
  await transport.initialize();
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
    models.map((value) => ({ value, displayName: value, description: '' }))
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
  assert.equal((await live.requestModelSwitch(fallback.model, fallback.provider)).success, true);
  await live.ensureQueryStarted();
  const deadline = Date.now() + 15_000;
  while (!live.queryObject && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const usage = await live.queryObject?.getContextUsage();
  evidence.fallback = { model: usage?.model, threshold: usage?.autoCompactThreshold };
  assert.match(usage?.model ?? '', /sonnet/);
  assert.equal(usage?.autoCompactThreshold, 350_000);
  evidence.passed = true;
} finally {
  await transport?.close();
  await app?.cleanup();
  QueryOptionsBuilder.prototype.build = build;
  fixture.closeAllConnections();
  await new Promise<void>((done) => fixture.close(() => done()));
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/neo-active-model-compact.json'), JSON.stringify({ ...evidence, calls }, null, 2));
}
