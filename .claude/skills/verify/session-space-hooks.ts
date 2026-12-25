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
for (const name of ['workspace', 'evidence']) mkdirSync(join(run, name), { recursive: true });
execFileSync('git', ['-C', join(run, 'workspace'), 'init', '-q', '-b', 'main']);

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
const clients: InstanceType<typeof Client>[] = [];
const evidence: Record<string, unknown> = { space: on ? 'on' : 'off' };
try {
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.joinChannel('global');
  const announced: string[] = [];
  hub.onEvent<{ spaceId: string }>('space.updated', ({ spaceId }) => void announced.push(spaceId));

  const door = async (name: string, input: unknown) =>
    (await hub.request('operation.invoke', { name, input })) as Record<string, unknown>;
  const plain = async () =>
    (
      await hub.request<{ sessionId: string }>('session.create', {
        workspacePath: join(run, 'workspace'),
        config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off', queryMode: 'manual' },
      })
    ).sessionId;
  const spawn = (parentSessionId: string) => door('session.clone.spawn', { parentSessionId });
  const report = async (sessionId: string, summary: string) => {
    const agent = await app.sessionManager.getSessionAsync(sessionId);
    assert(agent);
    const client = new Client({ name: 'session-hooks-proof', version: '1' });
    clients.push(client);
    const [left, right] = InMemoryTransport.createLinkedPair();
    await (await agent.getOperationMcpServer()).instance.connect(left);
    await client.connect(right);
    const reply = await client.callTool({
      name: 'invoke',
      arguments: { name: 'session.clone.return', input: { summary } },
    });
    const text = (reply.content as { text: string }[])[0].text;
    assert(!reply.isError, text);
    return JSON.parse(text);
  };

  const { extensions } = (await door('daemon.extensions', {})) as {
    extensions: { id: string }[];
  };
  evidence.spaceExtensionEntries = extensions.filter(({ id }) => id === 'space').length;
  assert.equal(evidence.spaceExtensionEntries, on ? 1 : 0);

  const ordinary = await plain();
  const copy = await spawn(ordinary);
  assert.equal(copy.accepted, true, JSON.stringify(copy));
  evidence.ordinaryReport = await report(copy.sessionId as string, 'ordinary done');
  assert.equal((evidence.ordinaryReport as { accepted: boolean }).accepted, true);
  await hub.request('session.delete', { sessionId: copy.sessionId });
  assert.equal(app.db.getSession(copy.sessionId as string), null);

  const stray = await plain();
  await app.db.updateSession(stray, { context: { spaceId: 'gone' } });
  evidence.strayCopy = await spawn(stray);
  assert.deepEqual(evidence.strayCopy, {
    accepted: false,
    reason: 'parent_unavailable',
    message: 'Only a Space agent session can be cloned',
  });
  await hub.request('session.archive', { sessionId: stray, confirmed: true });
  assert.equal(app.db.getSession(stray)?.status, 'archived');

  if (on) {
    const { id: spaceId } = await hub.request<{ id: string }>('space.create', {
      name: 'Workshop',
      workspacePath: join(run, 'workspace'),
      seedAgentTemplateKeys: [],
    });
    const { agent } = await hub.request<{ agent: { id: string } }>('spaceAgentV2.create', {
      spaceId,
      displayName: 'helper',
      handle: 'helper',
      modelPool: [{ provider: 'anthropic', model: 'sonnet', maxConcurrent: 1, weight: 1 }],
    });
    const parent = (await door('agent.session.ensure', { spaceId, agentId: agent.id }))
      .sessionId as string;
    const members = () =>
      JSON.parse(
        (
          app.db
            .getDatabase()
            .prepare('SELECT session_ids FROM spaces WHERE id = ?')
            .get(spaceId) as { session_ids: string }
        ).session_ids
      ) as string[];
    const clone = async () => {
      const made = await spawn(parent);
      assert.equal(made.accepted, true, JSON.stringify(made));
      const id = made.sessionId as string;
      assert(members().includes(id), 'clone did not join the Space');
      return id;
    };
    const first = await clone();
    const second = await clone();

    await hub.request('space.pause', { id: spaceId });
    const paused = {
      accepted: false,
      reason: 'parent_unavailable',
      message: `Space is not active: ${spaceId}`,
    };
    evidence.pausedCopy = await spawn(parent);
    assert.deepEqual(evidence.pausedCopy, paused);
    evidence.pausedReport = await report(first, 'blocked');
    assert.deepEqual(evidence.pausedReport, paused);
    await hub.request('space.resume', { id: spaceId });

    for (const [method, id] of [
      ['session.delete', first],
      ['session.archive', second],
    ]) {
      await Bun.sleep(300);
      const before = announced.length;
      await hub.request(method, { sessionId: id, confirmed: true });
      for (let tries = 0; tries < 80 && announced.length === before; tries++) await Bun.sleep(25);
      assert(!members().includes(id), `${method} left the session in the Space`);
      assert(announced.slice(before).includes(spaceId), `${method} sent no space.updated`);
    }
    evidence.membersAfter = members().length;
  }
  evidence.pass = true;
  console.log(`PASS: sessions copy, report, delete and archive with Space ${evidence.space}`);
} finally {
  for (const client of clients) await client.close().catch(() => {});
  await transport.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/session-hooks.json'), JSON.stringify(evidence, null, 2));
}
