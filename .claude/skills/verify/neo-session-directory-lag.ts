import assert from 'node:assert/strict';
import { mock } from 'bun:test';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { frontSessionId } from '../../../packages/daemon/src/lib/neo/front-mode.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { globalSettingsWrites } from '../../../packages/daemon/src/storage/repositories/global-settings-writes.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { observeSlowFile } from './slow-file.ts';

const [mode, runText] = process.argv.slice(-2);
const run = resolve(runText);
assert(mode === 'front' || mode === 'sdk');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
assert.equal(process.env.GH_TOKEN, undefined);
assert.equal(process.env.GITHUB_TOKEN, undefined);
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
process.chdir(run);
const userFolder = join(run, 'home/Neo');
const workspace = join(run, 'workspace');
const evidence = join(run, 'evidence');
mkdirSync(evidence);
mkdirSync(workspace);
for (const name of ['gh', 'ps', 'open', 'claude'])
  writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const conversation = crypto.randomUUID();
const root = `neo:${conversation}`;
const expectedGh = join(tmpdir(), 'hyperneo-neo', root.replaceAll(':', '-'), 'gh');
const promptText = 'Synthetic Neo request';
const received = Promise.withResolvers<{ message: string; ghConfigReady: boolean }>();
const sdk = await import('../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query({ prompt, options }: { prompt: AsyncIterable<unknown> | string; options: Options }) {
    const closed = Promise.withResolvers<void>();
    return {
      async *[Symbol.asyncIterator]() {
        if (typeof prompt === 'string' || options.env?.HYPERNEO_SESSION_ID !== root) return;
        const input = await prompt[Symbol.asyncIterator]().next();
        received.resolve({
          message: JSON.stringify(input.value),
          ghConfigReady: options.env.GH_CONFIG_DIR === expectedGh &&
            options.env.GH_TOKEN === '' && statSync(expectedGh).isDirectory(),
        });
        yield {
          type: 'system', subtype: 'init', uuid: crypto.randomUUID(), session_id: crypto.randomUUID(),
          cwd: workspace, model: 'haiku', permissionMode: 'default', apiKeySource: 'user',
          claude_code_version: 'synthetic', tools: [], skills: [], plugins: [], mcp_servers: [],
          slash_commands: [], output_style: 'default',
        };
        await closed.promise;
      },
      close: closed.resolve,
      interrupt: async () => closed.resolve(),
      supportedModels: async () => [],
      supportedCommands: async () => [],
      setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
    };
  },
}));
const originalFetch = globalThis.fetch;
globalThis.fetch = (() => { throw new Error('External HTTP disabled'); }) as typeof fetch;

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { initializeProviders } = await import('../../../packages/daemon/src/lib/providers/factory.ts');
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: userFolder }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const providers = initializeProviders();
providers.unregister('anthropic');
providers.register({
  id: 'anthropic',
  displayName: 'Synthetic provider',
  capabilities: { nativeWebTools: true },
  isAvailable: async () => true,
  ownsModel: () => true,
  buildSdkConfig: () => ({ envVars: {} }),
} as Parameters<typeof providers.register>[0]);
const hub = new MessageHub({ defaultSessionId: 'global' });
const ws = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
hub.registerTransport(ws);
try {
  await app.spaceRuntimeService.ready();
  await ws.connect();
  const config = { provider: 'anthropic', model: 'haiku', thinkingLevel: 'off' } as const;
  const now = new Date().toISOString();
  await app.db.createSession({
    id: root, title: 'Synthetic Neo', workspacePath: workspace, createdAt: now,
    lastActiveAt: now, status: 'active', config: { ...config, queryMode: 'immediate' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  const repo = new NeoRepository(app.db.getDatabase());
  repo.reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  assert.equal(repo.conversationId(), conversation);
  if (mode === 'front') {
    await app.db.gateway.call(globalSettingsWrites, 'neoFrontModel', config);
    await observeSlowFile(run, userFolder, 'mkdir', async () => {
      const result = await hub.request<{ ok: boolean }>('operation.invoke', {
        name: 'neo.front.set', input: { enabled: true },
      });
      const session = app.db.getSession(frontSessionId(conversation));
      const outcome = {
        enabled: result.ok && app.db.getGlobalSettings().neo?.front?.enabled === true,
        frontActive: session?.status === 'active',
        workspaceReady: session?.workspacePath === userFolder && statSync(userFolder).isDirectory(),
        executionWorkspaceKept: session?.metadata.executionProjectPath === workspace,
      };
      writeFileSync(join(evidence, 'outcome.json'), JSON.stringify(outcome));
      assert.deepEqual(outcome, { enabled: true, frontActive: true, workspaceReady: true, executionWorkspaceKept: true });
    });
  } else {
    await observeSlowFile(run, expectedGh, 'mkdir', async () => {
      const sent = await hub.request<{ success?: boolean; error?: string }>('message.send', {
        sessionId: root, content: promptText,
      });
      assert(!sent.error, sent.error);
      const deadline = AbortSignal.timeout(20_000);
      const timeout = new Promise<never>((_, reject) => {
        deadline.addEventListener('abort', () => reject(new Error('Neo SDK did not receive the input')), { once: true });
      });
      const observation = await Promise.race([received.promise, timeout]);
      const outcome = { sdkReceivedInput: observation.message.includes(promptText), ghConfigReady: observation.ghConfigReady };
      writeFileSync(join(evidence, 'outcome.json'), JSON.stringify(outcome));
      assert.deepEqual(outcome, { sdkReceivedInput: true, ghConfigReady: true });
    });
  }
} finally {
  await ws.close();
  hub.cleanup();
  await app.cleanup();
  globalThis.fetch = originalFetch;
  mock.restore();
}
