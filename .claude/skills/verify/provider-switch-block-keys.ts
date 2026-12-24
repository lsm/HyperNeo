process.env.HYPERNEO_SPACE ??= 'on';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  getSDKProjectDir,
  getSDKSessionFilePath,
} from '../../../packages/daemon/src/lib/sdk-session-file-manager.ts';
import { mock } from 'bun:test';
import type { Session } from '@hyperneo/shared';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace', 'evidence', 'bin'])
  mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const workspace = join(run, 'workspace');
const sdk = await import(
  '../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs'
);
const returnToAnthropic = process.argv.includes('--return-to-anthropic');
const large = process.argv.includes('--large-transcript');
const LARGE_BYTES = 800_000_000;
const BLOCK_LIMIT_MS = 250;
let longestBlockMs = 0;
let watch: ReturnType<typeof setInterval> | undefined;
const watchBlocks = () => {
  let last = performance.now();
  watch = setInterval(() => {
    const now = performance.now();
    longestBlockMs = Math.max(longestBlockMs, now - last - 5);
    last = now;
  }, 5);
};
const pad = (file: string) => {
  const fd = openSync(file, 'a');
  const filler = 'x'.repeat(2_000);
  let batch = '';
  for (let n = 0; n < 2_000; n++)
    batch += `${JSON.stringify({ type: n % 2 ? 'user' : 'assistant', uuid: `pad-${n}`, message: { role: n % 2 ? 'user' : 'assistant', content: [{ type: 'text', text: filler }] } })}\n`;
  for (let written = 0; written < LARGE_BYTES; written += batch.length) writeSync(fd, batch);
  closeSync(fd);
};
const readHead = (file: string) => {
  const fd = openSync(file, 'r');
  const head = Buffer.alloc(64 * 1024);
  const text = head.toString('utf8', 0, readSync(fd, head, 0, head.length, 0));
  closeSync(fd);
  return text.slice(0, text.lastIndexOf('\n'));
};
const mcpBlocks = [
  { type: 'mcp_tool_use', id: 'mcpu_synthetic', name: 'lookup', input: { query: 'weather' } },
  {
    type: 'mcp_tool_result',
    tool_use_id: 'mcpu_synthetic',
    content: [{ type: 'text', text: 'Sunny' }],
  },
];
const starts: { model: string; replayedBlocks: { type: string; text?: string }[] }[] = [];
const releases: (() => void)[] = [];
let sdkSessionId = '';
const replayedBlocks = () =>
  (large ? readHead : (file: string) => readFileSync(file, 'utf8'))(
    getSDKSessionFilePath(workspace, sdkSessionId)
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .flatMap((line) => (Array.isArray(line.message?.content) ? line.message.content : []));
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query: ({
    prompt,
    options,
  }: {
    prompt: AsyncIterable<unknown> | string;
    options?: { model?: string };
  }) => {
    let release = () => {};
    const held = new Promise<void>((done) => {
      release = done;
      releases.push(done);
    });
    const turn = starts.length;
    const first = turn === 0;
    const backOnAnthropic = returnToAnthropic && turn === 2;
    const history = typeof prompt === 'string' || first ? [] : replayedBlocks();
    const rejected =
      backOnAnthropic &&
      history.some((block: { type: string }) => mcpBlocks.some((mcp) => block.type === mcp.type));
    if (typeof prompt !== 'string' && !first) clearInterval(watch);
    if (typeof prompt !== 'string')
      starts.push({ model: options?.model ?? '', replayedBlocks: history });
    return {
      async *[Symbol.asyncIterator]() {
        if (typeof prompt === 'string') {
          yield {
            type: 'assistant',
            message: { role: 'assistant', content: [{ type: 'text', text: 'Synthetic title' }] },
          };
          return;
        }
        const feed = prompt[Symbol.asyncIterator]();
        const input = await feed.next();
        void feed.next().catch(() => {});
        if (first) {
          sdkSessionId = crypto.randomUUID();
          mkdirSync(getSDKProjectDir(workspace), { recursive: true });
          const file = getSDKSessionFilePath(workspace, sdkSessionId);
          const user = { ...(input.value as object), type: 'user', parentUuid: null };
          writeFileSync(file, JSON.stringify(user) + '\n');
          appendFileSync(
            file,
            JSON.stringify({
              type: 'assistant',
              uuid: crypto.randomUUID(),
              parentUuid: (user as { uuid?: string }).uuid ?? null,
              message: {
                role: 'assistant',
                content: [
                  {
                    type: 'tool_use',
                    id: 'toolu_synthetic',
                    name: 'Bash',
                    input: { command: 'ls' },
                    text: '',
                    thinking: 'synthetic reasoning from the other provider',
                  },
                ],
              },
            }) + '\n'
          );
        }
        if (first && large) {
          pad(getSDKSessionFilePath(workspace, sdkSessionId));
          setTimeout(watchBlocks, 0);
        }
        if (returnToAnthropic && turn === 1) {
          appendFileSync(
            getSDKSessionFilePath(workspace, sdkSessionId),
            JSON.stringify({
              type: 'assistant',
              uuid: crypto.randomUUID(),
              message: { role: 'assistant', content: mcpBlocks },
            }) + '\n'
          );
        }
        yield {
          type: 'system',
          subtype: 'init',
          uuid: crypto.randomUUID(),
          session_id: sdkSessionId,
          cwd: workspace,
          model: options?.model ?? 'haiku',
          permissionMode: 'default',
          apiKeySource: 'user',
          claude_code_version: 'synthetic',
          tools: [],
          skills: [],
          plugins: [],
          mcp_servers: [],
          slash_commands: [],
          output_style: 'default',
        };
        yield {
          type: 'result',
          subtype: 'success',
          uuid: crypto.randomUUID(),
          session_id: sdkSessionId,
          parent_tool_use_id: null,
          is_error: first || rejected,
          result: first
            ? 'API Error: 429 rate_limit_error: too many requests'
            : rejected
              ? "API Error: 400 messages: Input tag 'mcp_tool_use' does not match any expected tags"
              : backOnAnthropic
                ? 'ANTHROPIC_RECOVERED'
                : 'SWITCH_RECOVERED',
          duration_ms: 1,
          duration_api_ms: 1,
          num_turns: 1,
          total_cost_usd: 0,
          usage: { input_tokens: 1, output_tokens: 1 },
          modelUsage: {},
          permission_denials: [],
          ...(first ? { api_error_status: 429, terminal_reason: 'blocking_limit' } : {}),
        };
        await held;
      },
      interrupt: async () => release(),
      close: () => release(),
      supportedModels: async () => [],
      supportedCommands: async () => [],
      setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
    };
  },
}));
const originalFetch = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error('External HTTP disabled');
}) as typeof fetch;
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { MessageHub, WebSocketClientTransport } = await import(
  '../../../packages/shared/src/mod.ts'
);
const app = await createDaemonApp({
  config: {
    ...getConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: workspace,
    }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket,
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
});
hub.registerTransport(transport);
const evidence: Record<string, unknown> = {
  surface: 'message.send, session.get and message.sdkMessages RPC; SDK transcript on resume',
  scriptedSdk: true,
  passed: false,
  starts,
};
const until = async (
  check: () => boolean | Promise<boolean>,
  label: string,
  timeout = large ? 60_000 : 15_000
) => {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    assert(Date.now() < deadline, label);
    await new Promise((done) => setTimeout(done, 25));
  }
};
try {
  await transport.initialize();
  for (const [providerId, isDefault] of [
    ['anthropic', true],
    ['glm', false],
  ] as const)
    await hub.request('providers.create', {
      params: {
        providerId,
        displayName: `Synthetic ${providerId}`,
        kind: 'built_in',
        authType: 'api_key',
        isEnabled: true,
        isDefault,
        sortOrder: isDefault ? 0 : 1,
      },
      credentials: { apiKey: 'synthetic-never-sent' },
    });
  const registry = await hub.request<{ servers: { id: string }[] }>('mcp.registry.list', {});
  for (const server of registry.servers)
    await hub.request('mcp.registry.setEnabled', { id: server.id, enabled: false });
  await app.settingsManager.updateGlobalSettingsAsync({
    fallbackModels: [{ provider: 'glm', model: returnToAnthropic ? 'glm-5.3' : 'glm-5' }],
  });
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
    workspacePath: workspace,
    title: 'Synthetic provider switch',
    config: { provider: 'anthropic', model: 'haiku', thinkingLevel: 'off' },
  });
  await hub.request('message.send', { sessionId, content: 'Keep going after the switch.' });
  await until(async () => {
    const { sdkMessages } = await hub.request<{
      sdkMessages: { type: string; result?: string }[];
    }>('message.sdkMessages', { sessionId });
    return sdkMessages.some((m) => m.type === 'result' && m.result === 'SWITCH_RECOVERED');
  }, 'The fallback provider never answered the retained prompt');
  evidence.session = (await hub.request<{ session: Session }>('session.get', { sessionId })).session;
  assert.equal((evidence.session as Session).config.provider, 'glm');
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1].replayedBlocks.filter((block) => block.type === 'tool_use'), [
    { type: 'tool_use', id: 'toolu_synthetic', name: 'Bash', input: { command: 'ls' } },
  ]);
  if (large) {
    evidence.transcriptMB = Math.round(
      statSync(getSDKSessionFilePath(workspace, sdkSessionId)).size / 1e6
    );
    evidence.longestBlockMs = Math.round(longestBlockMs);
    console.log(
      JSON.stringify({ transcriptMB: evidence.transcriptMB, longestBlockMs: evidence.longestBlockMs })
    );
    assert.ok(longestBlockMs > 0 && longestBlockMs < BLOCK_LIMIT_MS, `Blocked ${longestBlockMs} ms`);
  }
  if (returnToAnthropic) {
    assert.match((evidence.session as Session).config.model, /^glm-5\.3/);
    const switched = await hub.request<{ success: boolean; error?: string }>(
      'session.model.switch',
      { sessionId, model: 'opus', provider: 'anthropic' }
    );
    assert.equal(switched.success, true, switched.error);
    await hub.request('message.send', { sessionId, content: 'What did the tool find?' });
    await until(async () => {
      const { sdkMessages } = await hub.request<{
        sdkMessages: { type: string; result?: string }[];
      }>('message.sdkMessages', { sessionId });
      const result = sdkMessages.find(
        (m) => m.type === 'result' && /ANTHROPIC_RECOVERED|API Error: 400/.test(m.result ?? '')
      );
      if (!result) return false;
      evidence.returnResult = result.result;
      return true;
    }, 'The turn after switching back never settled');
    assert.equal(evidence.returnResult, 'ANTHROPIC_RECOVERED');
    assert.equal(starts.length, 3);
    const { session } = await hub.request<{ session: Session }>('session.get', { sessionId });
    assert.equal(session.config.provider, 'anthropic');
    assert.match(session.config.model, /opus/);
    evidence.returnSession = { provider: session.config.provider, model: session.config.model };
    const history = starts[2].replayedBlocks;
    assert(history.some((block) => block.type === 'text' && block.text?.includes('lookup')));
    assert(history.some((block) => block.type === 'text' && block.text?.includes('Sunny')));
  }
  evidence.passed = true;
} finally {
  await transport.close();
  await app.cleanup();
  for (const release of releases) release();
  globalThis.fetch = originalFetch;
  evidence.resourcesStopped = true;
  writeFileSync(
    join(run, 'evidence/provider-switch-block-keys.json'),
    JSON.stringify(evidence, null, 2).replaceAll(run, '<synthetic-run>')
  );
}
process.exit(0);
