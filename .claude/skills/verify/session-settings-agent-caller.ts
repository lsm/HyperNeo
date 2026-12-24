import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';

const run = resolve(process.argv[2]);
const on = process.env.HYPERNEO_SPACE === 'on';
assert(['on', 'off'].includes(process.env.HYPERNEO_SPACE ?? ''));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace', 'other', 'evidence']) mkdirSync(join(run, name), { recursive: true });
for (const name of ['workspace', 'other'])
  execFileSync('git', ['-C', join(run, name), 'init', '-q', '-b', 'main']);

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { createLocalSocket } = await import(
  '../../../packages/daemon/src/lib/pairing/local-credential.ts'
);
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');

const app = await createDaemonApp({
  config: {
    ...getConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: join(run, 'workspace'),
    }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
const client = new Client({ name: 'session-settings-proof', version: '1' });
const evidence: Record<string, unknown> = { space: on ? 'on' : 'off' };
try {
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();

  const plain = async (dir: string) =>
    (
      await hub.request<{ sessionId: string }>('session.create', {
        workspacePath: join(run, dir),
        config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off', queryMode: 'manual' },
      })
    ).sessionId;
  const door = async (name: string, input: unknown) =>
    (await hub.request('operation.invoke', { name, input })) as Record<string, unknown>;
  const spaceAgent = async (dir: string) => {
    const { id: spaceId } = await hub.request<{ id: string }>('space.create', {
      name: dir,
      workspacePath: join(run, dir),
      seedAgentTemplateKeys: [],
    });
    const create = async (handle: string) => {
      const { agent } = await hub.request<{ agent: { id: string } }>('spaceAgentV2.create', {
        spaceId,
        displayName: handle,
        handle,
        modelPool: [{ provider: 'anthropic', model: 'sonnet', maxConcurrent: 1, weight: 1 }],
      });
      const ensured = await door('agent.session.ensure', { spaceId, agentId: agent.id });
      const sessionId = ensured.sessionId;
      assert(typeof sessionId === 'string', JSON.stringify(ensured));
      return sessionId;
    };
    return { create };
  };

  let caller: string, near: string, far: string;
  if (on) {
    const mine = await spaceAgent('workspace');
    const theirs = await spaceAgent('other');
    caller = await mine.create('caller');
    near = await mine.create('near');
    far = await theirs.create('far');
  } else {
    caller = await plain('workspace');
    near = await plain('workspace');
    far = await plain('other');
  }

  const agent = await app.sessionManager.getSessionAsync(caller);
  assert(agent);
  const [left, right] = InMemoryTransport.createLinkedPair();
  await (await agent.getOperationMcpServer()).instance.connect(left);
  await client.connect(right);
  const invoke = async (name: string, input: unknown) => {
    const reply = await client.callTool({ name: 'invoke', arguments: { name, input } });
    const text = (reply.content as { text: string }[])[0].text;
    return reply.isError ? { error: text } : JSON.parse(text);
  };
  const level = (sessionId: string) => app.db.getSession(sessionId)?.config.thinkingLevel;
  const attempt = async (sessionId: string) => ({
    read: await invoke('session.runtimeSettings.read', { sessionId }),
    update: await invoke('session.runtimeSettings.update', { sessionId, thinkingLevel: 'high' }),
    stored: level(sessionId),
  });

  evidence.near = await attempt(near);
  evidence.far = await attempt(far);
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
  const results = evidence as {
    near: Awaited<ReturnType<typeof attempt>>;
    far: Awaited<ReturnType<typeof attempt>>;
  };

  if (on) {
    assert.equal(results.near.read.ok, true);
    assert.equal(results.near.update.ok, true);
    assert.equal(results.near.stored, 'high');
  }
  for (const refused of on ? [results.far] : [results.near, results.far]) {
    assert.deepEqual(refused.read, { ok: false, reason: 'session_not_found' });
    assert.deepEqual(refused.update, { ok: false, reason: 'denied' });
    assert.notEqual(refused.stored, 'high');
  }
  evidence.pass = true;
} finally {
  await client.close().catch(() => {});
  await transport.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/session-settings.json'), JSON.stringify(evidence, null, 2));
}
