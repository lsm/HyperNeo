import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { mock } from 'bun:test';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
const workspacePath = join(run, 'workspace');
const root = join(run, 'tmp', 'hyperneo-settings') + '/';
fs.mkdirSync(workspacePath);
process.env.TEST_SDK_SESSION_DIR = join(run, 'sdk');
const sdkSessionId = crypto.randomUUID();
const cancel = process.argv.includes('cancel');
const delayMs = 1200;
let syncWrites = 0;
let asyncWrites = 0;
let writeStartedAt = 0;
const started = Promise.withResolvers<void>();
const loaded = Promise.withResolvers<string>();

const writeSync = fs.writeFileSync;
const write = fsp.writeFile;
mock.module('node:fs', () => ({
  ...fs,
  writeFileSync: new Proxy(writeSync, {
    apply(target, self, args) {
      if (String(args[0]).startsWith(root)) {
        syncWrites++;
        writeStartedAt = performance.now();
        started.resolve();
        Bun.sleepSync(delayMs);
      }
      return Reflect.apply(target, self, args);
    },
  }),
}));
mock.module('node:fs/promises', () => ({
  ...fsp,
  writeFile: new Proxy(write, {
    async apply(target, self, args) {
      if (String(args[0]).startsWith(root)) {
        asyncWrites++;
        writeStartedAt = performance.now();
        started.resolve();
        await Bun.sleep(delayMs);
      }
      return Reflect.apply(target, self, args);
    },
  }),
}));

const sdk = await import('../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
let launches = 0;
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query({ options }: { options: Options }) {
    launches++;
    assert.equal(options.resume, sdkSessionId);
    assert(!fs.existsSync(join(workspacePath, '.claude')), 'SDK preparation left project settings');
    const settings = options.settings;
    assert(typeof settings === 'string' && settings.startsWith(root));
    assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).env.HYPERNEO_PROOF_SETTING, 'kept');
    assert.equal(fs.statSync(settings).mode & 0o777, 0o600);
    loaded.resolve(settings);
    const closed = Promise.withResolvers<void>();
    return {
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'system', subtype: 'init', uuid: crypto.randomUUID(), session_id: sdkSessionId,
          cwd: workspacePath, model: 'haiku', permissionMode: 'default', apiKeySource: 'user',
          claude_code_version: 'synthetic', tools: [], skills: [], plugins: [], mcp_servers: [],
          slash_commands: [], output_style: 'default',
        };
        await closed.promise;
      },
      close: closed.resolve,
      interrupt: async () => closed.resolve(),
      supportedModels: async () => [],
      setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
    };
  },
}));

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { getSDKSessionFilePath } = await import('../../../packages/daemon/src/lib/sdk-session-file-manager.ts');
const transcript = await getSDKSessionFilePath(workspacePath, sdkSessionId);
fs.mkdirSync(dirname(transcript), { recursive: true });
const history = JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'resume' } }) + '\n';
fs.writeFileSync(transcript, history);

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: workspacePath }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const { initializeProviders } = await import('../../../packages/daemon/src/lib/providers/factory.ts');
const registry = initializeProviders();
registry.unregister('anthropic');
registry.register({
  id: 'anthropic',
  displayName: 'Synthetic provider',
  capabilities: { nativeWebTools: true },

  isAvailable: async () => true,
  ownsModel: () => true,
  buildSdkConfig: () => ({ envVars: {} }),
} as Parameters<typeof registry.register>[0]);
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
const hub = new MessageHub({ defaultSessionId: 'global' });
hub.registerTransport(transport);
const timeout = new Promise<never>((_, reject) => {
  AbortSignal.timeout(20_000).addEventListener('abort', () => reject(new Error('SDK settings proof timed out')), { once: true });
});
const bounded = <T>(operation: Promise<T>) => Promise.race([operation, timeout]);
try {
  await transport.initialize();
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
    workspacePath,
    title: 'Synthetic resume',
    config: { provider: 'anthropic', model: 'haiku', thinkingLevel: 'off', queryMode: 'manual' },
  });
  const agent = await app.sessionManager.getSessionAsync(sessionId, { startQuery: false }, false);
  assert(agent);
  await app.db.updateSession(sessionId, { sdkSessionId, sdkOriginPath: workspacePath });
  Object.assign(agent.getSessionData(), { sdkSessionId, sdkOriginPath: workspacePath });
  const build = agent.optionsBuilder.build.bind(agent.optionsBuilder);
  agent.optionsBuilder.build = async (...args) => {
    const options = await build(...args);
    assert(options.settings && typeof options.settings === 'object');
    options.settings.env = { ...options.settings.env, HYPERNEO_PROOF_SETTING: 'kept' };
    return options;
  };
  const resumed = hub.request<{ success: boolean; error?: string }>('session.sdkResumeChoice', {
    sessionId,
    choice: 'leave_as_is',
    messageUuid: crypto.randomUUID(),
  });
  await bounded(Promise.race([
    started.promise,
    resumed.then((result) => assert(result.success, result.error)),
  ]));
  await bounded(started.promise);
  const read = await hub.request<{ session: { id: string } }>('session.get', { sessionId });
  const readMs = performance.now() - writeStartedAt;
  assert.equal(read.session.id, sessionId);
  const result = await bounded(resumed);
  assert(result.success, result.error);
  if (!cancel) await bounded(loaded.promise);
  await hub.request('session.resetQuery', { sessionId, restartQuery: false });
  const filesLeft = fs.readdirSync(root).flatMap((dir) => fs.readdirSync(join(root, dir))).length;
  assert.equal(fs.readFileSync(transcript, 'utf8'), history);
  const evidence = { cancel, delayMs, readMs, syncWrites, asyncWrites, launches, filesLeft, transcriptBytes: Buffer.byteLength(history) };
  console.log(JSON.stringify(evidence));
  assert(readMs < 500, JSON.stringify(evidence));
  assert.equal(syncWrites, 0);
  assert.equal(asyncWrites, 1);
  assert.equal(launches, cancel ? 0 : 1);
  assert.equal(filesLeft, 0);
} finally {
  await transport.close();
  await app.cleanup();
  mock.restore();
}
