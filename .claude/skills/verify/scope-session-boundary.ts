import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inspect } from 'node:util';
import { mock } from 'bun:test';

const run = resolve(process.argv[2]);
const on = process.env.HYPERNEO_SPACE === 'on';
assert(['on', 'off'].includes(process.env.HYPERNEO_SPACE ?? ''));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace', 'outside', 'evidence']) mkdirSync(join(run, name), { recursive: true });
execFileSync('git', ['-C', join(run, 'workspace'), 'init', '-q', '-b', 'main']);
process.env.LOG_LEVEL = 'info';

const logged: string[] = [];
for (const method of ['log', 'info'] as const)
  console[method] = (...args: unknown[]) => void logged.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg))).join(' '));

const prompts: string[] = [];
const sdk = await import('../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query: ({ prompt }: { prompt: AsyncIterable<{ message?: { content?: unknown } }> }) => {
    let finish!: () => void;
    const ended = new Promise<void>((done) => (finish = done));
    const session_id = crypto.randomUUID();
    return {
      async *[Symbol.asyncIterator]() {
        const feed = prompt[Symbol.asyncIterator]();
        const read = async () => {
          const next = await feed.next();
          if (!next.done) prompts.push(JSON.stringify(next.value?.message?.content));
          return next.done;
        };
        await read();
        yield { type: 'system', subtype: 'init', uuid: crypto.randomUUID(), session_id, parent_tool_use_id: null, cwd: join(run, 'workspace'), model: 'claude-haiku-4-5-20251001', permissionMode: 'default', apiKeySource: 'user', claude_code_version: 'scripted', tools: [], skills: [], plugins: [], mcp_servers: [], slash_commands: [], output_style: 'default' };
        void (async () => {
          while (!(await read()));
        })().catch(() => {});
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

async function start() {
  const app = await createDaemonApp({
    config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }), disableWorktrees: true },
    verbose: false,
  });
  assert.notEqual(app.server.port, 8399);
  const transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
  });
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.joinChannel('global');
  return { app, hub, stop: async () => (await transport.close(), await app.cleanup()) };
}

async function until(label: string, read: () => unknown) {
  for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(25)) if (read()) return;
  throw new Error(`Timed out: ${label}`);
}

const user = (content: string) => ({ type: 'user' as const, uuid: crypto.randomUUID(), session_id: '', parent_tool_use_id: null, message: { role: 'user' as const, content } });
const config = { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off' as const };
const evidence: Record<string, unknown> = { space: on ? 'on' : 'off', scriptedModel: true };
let daemon = await start();
try {
  const { app, hub } = daemon;
  await hub.request('providers.create', { params: { providerId: 'anthropic', displayName: 'Synthetic only', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 }, credentials: { apiKey: 'synthetic-never-sent' } });
  const create = async () =>
    (await hub.request<{ sessionId: string }>('session.create', { workspacePath: join(run, 'workspace'), config: { ...config, queryMode: 'manual' } })).sessionId;
  const found = async (sessionId: string) => {
    let results: Array<{ spaceId?: string; taskNumber?: number }> = [];
    for (const end = Date.now() + 15_000; Date.now() < end && results.length === 0; await Bun.sleep(50))
      ({ results } = await hub.request<{ results: typeof results }>('message.search', { query: 'kettle', sessionId }));
    return results.map(({ spaceId, taskNumber }) => ({ spaceId, taskNumber }));
  };

  if (on) {
    const { id: spaceId } = await hub.request<{ id: string }>('space.create', { name: 'Workshop', workspacePath: join(run, 'workspace'), seedAgentTemplateKeys: [] });
    const door = <T>(name: string, input: unknown) => hub.request<T>('operation.invoke', { name, input });
    const task = await door<{ id: string; taskNumber: number }>('task.create', { spaceId, title: 'Boil water', description: 'Synthetic' });

    const member = await create();
    await app.db.updateSession(member, { context: { spaceId, taskId: task.id } });
    app.db.saveSDKMessage(member, { type: 'assistant', uuid: crypto.randomUUID(), session_id: member, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'The kettle is warm.' }] } } as never);
    const indexed = await found(member);
    assert.deepEqual(indexed, [{ spaceId, taskNumber: task.taskNumber }]);
    await hub.request('session.update', { sessionId: member, title: 'Renamed' });
    assert.deepEqual(await found(member), indexed);
    evidence.taskSearch = indexed;

    const { sessionId: homeless } = await hub.request<{ sessionId: string }>('session.create', { config: { ...config, queryMode: 'manual' } });
    await app.db.updateSession(homeless, { context: { spaceId } });
    app.sessionManager.getCachedSession(homeless)!.getSessionData().context = { spaceId };
    await assert.rejects(hub.request('session.setWorkspace', { sessionId: homeless, workspacePath: join(run, 'outside'), worktreeMode: 'direct' }), /is not registered to space/);

    const { agent } = await hub.request<{ agent: { id: string } }>('spaceAgentV2.create', { spaceId, displayName: 'helper', handle: 'helper', modelPool: [{ provider: 'anthropic', model: 'haiku', maxConcurrent: 1, weight: 1 }] });
    const { sessionId: owned } = await door<{ sessionId: string }>('agent.session.ensure', { spaceId, agentId: agent.id });
    const refused = await hub.request<{ reason?: string; agentId?: string }>('session.archive', { sessionId: owned, confirmed: true });
    assert.equal(refused.reason, 'agent_primary_session');
    assert.equal(refused.agentId, agent.id);
    evidence.ownedArchive = refused.reason;

    await hub.request('message.send', { sessionId: owned, content: 'Hello' });
    await until('the query snapshot', () => logged.some((line) => line.includes('mcp servers visible') && line.includes(owned)));
    const snapshot = logged.find((line) => line.includes('mcp servers visible') && line.includes(owned))!;
    assert(snapshot.includes('"role":"long_term_agent"') && snapshot.includes(`"scopeId":"${spaceId}"`), snapshot);
    evidence.snapshot = snapshot.slice(snapshot.indexOf('{'));
  }

  const plain = await create();
  const scoped = await create();
  await app.db.updateSession(scoped, { context: { spaceId: 'left-over' } });
  if (!on) {
    app.db.saveSDKMessage(plain, { type: 'assistant', uuid: crypto.randomUUID(), session_id: plain, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'The kettle is warm.' }] } } as never);
    evidence.plainSearch = await found(plain);
    assert.deepEqual(evidence.plainSearch, [{ spaceId: undefined, taskNumber: undefined }]);
  }
  for (const [sessionId, content] of [[plain, 'queued in a plain chat'], [scoped, 'queued in a scoped chat']]) {
    await app.db.updateSession(sessionId, { config: { ...app.db.getSession(sessionId)!.config, queryMode: 'immediate' } });
    await app.db.saveUserMessage(sessionId, user(content) as never, 'deferred');
  }
  await daemon.stop();

  daemon = await start();
  prompts.length = 0;
  for (const sessionId of [scoped, plain]) await daemon.hub.request('session.get', { sessionId });
  await until('the plain queued message', () => prompts.some((text) => text.includes('plain chat')));
  await Bun.sleep(1_000);
  assert(!prompts.some((text) => text.includes('scoped chat')), 'opening a scoped chat replayed its queue');
  evidence.replayed = [...prompts];
  evidence.pass = true;
  process.stdout.write(`PASS: scoped sessions behave with Space ${evidence.space}\n`);
} finally {
  writeFileSync(join(run, 'evidence/scope-session-boundary.json'), JSON.stringify(evidence, null, 2));
  await daemon.stop();
}
