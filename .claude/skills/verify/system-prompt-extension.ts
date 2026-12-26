import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { mock } from 'bun:test';

const run = resolve(process.argv[2]);
const on = process.env.HYPERNEO_SPACE === 'on';
assert(['on', 'off'].includes(process.env.HYPERNEO_SPACE ?? ''));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
const workspace = join(run, 'workspace');
for (const dir of ['workspace', 'evidence', 'bin']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const identity = { GIT_AUTHOR_NAME: 'Proof', GIT_AUTHOR_EMAIL: 'proof@example.com', GIT_COMMITTER_NAME: 'Proof', GIT_COMMITTER_EMAIL: 'proof@example.com' };
const git = (...args: string[]) => execFileSync('git', ['-C', workspace, ...args], { env: { ...process.env, ...identity } });
git('init', '-q', '-b', 'main');
git('commit', '-q', '--allow-empty', '-m', 'Synthetic');

type SystemPrompt = string | { append?: string; prompt?: string } | undefined;
const received: { cwd?: string; systemPrompt: string }[] = [];
const sdk = await import('../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: { cwd?: string; systemPrompt?: SystemPrompt } }) => {
    let finish!: () => void;
    const ended = new Promise<void>((done) => (finish = done));
    const session_id = crypto.randomUUID();
    const stamp = () => ({ uuid: crypto.randomUUID(), session_id, parent_tool_use_id: null });
    return {
      async *[Symbol.asyncIterator]() {
        await prompt[Symbol.asyncIterator]().next();
        const given = options.systemPrompt;
        received.push({ cwd: options.cwd, systemPrompt: typeof given === 'string' ? given : (given?.append ?? given?.prompt ?? '') });
        yield { type: 'system', subtype: 'init', ...stamp(), cwd: options.cwd, model: 'claude-haiku-4-5-20251001', permissionMode: 'default', apiKeySource: 'user', claude_code_version: 'scripted', tools: [], skills: [], plugins: [], mcp_servers: [], slash_commands: [], output_style: 'default' };
        await ended;
      },
      close: finish,
      interrupt: async () => finish(),
      supportedModels: async () => [],
      supportedCommands: async () => [],
      setPermissionMode: async () => {},
      setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
      mcpServerStatus: async () => [],
    };
  },
}));

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { createLocalSocket } = await import('../../../packages/daemon/src/lib/pairing/local-credential.ts');
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');

const app = await createDaemonApp({
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: workspace }), disableWorktrees: true },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
const evidence: Record<string, unknown> = { space: on ? 'on' : 'off', scriptedModel: true };
const prompts: Record<string, string> = {};
try {
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.joinChannel('global');
  const invoke = <T>(name: string, input: unknown) => hub.request<T>('operation.invoke', { name, input });
  const started = async (label: string, start: () => Promise<unknown>) => {
    const before = received.length;
    await start();
    for (const end = Date.now() + 30_000; Date.now() < end && received.length === before; ) await Bun.sleep(25);
    assert.equal(received.length, before + 1, `${label} started one model turn`);
    prompts[label] = received[before].systemPrompt;
  };
  await hub.request('providers.create', { params: { providerId: 'anthropic', displayName: 'Synthetic only', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 }, credentials: { apiKey: 'synthetic-never-sent' } });

  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', { workspacePath: workspace, title: 'Plain', config: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off' } });
  await started('plain', () => hub.request('message.send', { sessionId, content: 'Hello' }));
  assert(prompts.plain.includes('Runtime Location'));
  assert.doesNotMatch(prompts.plain, /Your Space|Acting in the Space/);

  if (on) {
    const { id: spaceId } = await hub.request<{ id: string }>('space.create', { name: 'Workshop', workspacePath: workspace, instructions: 'Label every shelf.', seedAgentTemplateKeys: [] });
    const { agent } = await hub.request<{ agent: { id: string } }>('spaceAgentV2.create', {
      spaceId,
      displayName: 'Helper',
      handle: 'helper',
      modelPool: [{ provider: 'anthropic', model: 'haiku', maxConcurrent: 3, weight: 1 }],
    });
    const ensured = await invoke<{ sessionId: string }>('agent.session.ensure', { spaceId, agentId: agent.id });
    await started('agent', () => hub.request('message.send', { sessionId: ensured.sessionId, content: 'Hello' }));
    await started('worker', async () => {
      const task = await invoke<{ id: string }>('task.create', { spaceId, title: 'Sort the shelf', description: 'Synthetic' });
      const start = await invoke<{ accepted: boolean }>('task.start', { taskId: task.id, requestKey: 'proof' });
      assert.equal(start.accepted, true, JSON.stringify(start));
    });
    for (const label of ['agent', 'worker']) {
      const text = prompts[label];
      assert(text.includes(`You are working inside the Space "Workshop" (id: ${spaceId})`), label);
      assert(text.includes('Label every shelf.'), label);
      assert.match(text, /### Acting in the Space[\s\S]*operations\.list shows this session \d+ operations? across \d+ areas?/, label);
      assert.equal(text.split('## Your Space').length, 2, `${label} has one Space section`);
    }
    assert(prompts.agent.includes('Your role in it is the Space agent "Helper".'));
    assert(prompts.agent.includes('### Space Memory') && prompts.agent.includes('### Reading the Database'));
    assert(prompts.worker.includes('running one assigned Space task directly'));
    assert(!prompts.worker.includes('### Space Memory'));
  }
  evidence.pass = true;
  console.log(`PASS: ${Object.keys(prompts).join(', ')} system prompts with Space ${evidence.space}`);
} finally {
  const steady = (text: string) =>
    text.replaceAll(run, '<run>').replaceAll(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<id>').replaceAll(/\b(hn|workspace)-[0-9a-f]{8,12}\b/g, '$1-<hash>');
  for (const [label, text] of Object.entries(prompts)) writeFileSync(join(run, `evidence/${label}.txt`), steady(text));
  writeFileSync(join(run, 'evidence/system-prompt-extension.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
}
