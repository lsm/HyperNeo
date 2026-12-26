import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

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
const evidence: Record<string, unknown> = { space: on ? 'on' : 'off' };
try {
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.joinChannel('global');

  const config = {
    provider: 'anthropic',
    model: 'sonnet',
    thinkingLevel: 'off',
    queryMode: 'manual',
  } as const;
  const plain = async () =>
    (
      await hub.request<{ sessionId: string }>('session.create', {
        workspacePath: join(run, 'workspace'),
        config,
      })
    ).sessionId;
  const nest = async (parentSessionId: string, title: string, spaceId?: string) => {
    const sessionId = await app.sessionManager.createSession({
      workspacePath: join(run, 'workspace'),
      spaceId,
      parentSessionId,
      promptProvenance: app.db.getSession(parentSessionId)!.metadata.promptProvenance,
      config,
    });
    await app.db.updateSession(sessionId, { title });
    return sessionId;
  };
  type Outcome = { success: boolean; reason?: string; clones?: { id: string }[] };
  const remove = (method: string, sessionId: string, children?: string) =>
    hub.request<Outcome>(method, { sessionId, children, confirmed: true });
  const stored = (sessionId: string) => app.db.getSession(sessionId);

  for (const method of ['session.delete', 'session.archive']) {
    const parent = await plain();
    const child = await nest(parent, 'Plain clone');
    const asked = await remove(method, parent);
    assert.equal(asked.reason, 'has_clones');
    assert.deepEqual(
      asked.clones?.map(({ id }) => id),
      [child]
    );
    assert.equal((await remove(method, parent, 'flatten')).success, true);
    assert.equal(stored(child)?.status, 'active');
    assert.equal(stored(child)?.parentSessionId ?? null, null);
    assert.notEqual(stored(child)?.metadata.promptProvenance?.source, 'flattened_clone');

    const doomed = await plain();
    const follower = await nest(doomed, 'Following clone');
    assert.equal((await remove(method, doomed, 'cascade')).success, true);
    const after = stored(follower);
    if (method === 'session.delete') assert.equal(after, null);
    else assert.equal(after?.status, 'archived');
  }
  evidence.plainSessions = 'has_clones, flatten detaches, cascade follows the parent';

  if (on) {
    const created: string[] = [];
    hub.onEvent<{ agent: { sessionId: string | null } }>('spaceAgentV2.created', ({ agent }) => {
      if (agent.sessionId) created.push(agent.sessionId);
    });
    const { id: spaceId } = await hub.request<{ id: string }>('space.create', {
      name: 'Workshop',
      workspacePath: join(run, 'workspace'),
      seedAgentTemplateKeys: [],
    });
    await hub.joinChannel(`space:${spaceId}`);
    const { agent } = await hub.request<{ agent: { id: string } }>('spaceAgentV2.create', {
      spaceId,
      displayName: 'helper',
      handle: 'helper',
      instructions: 'Keep the workshop tidy.',
      modelPool: [{ provider: 'anthropic', model: 'sonnet', maxConcurrent: 1, weight: 1 }],
    });
    const ensured = (await hub.request('operation.invoke', {
      name: 'agent.session.ensure',
      input: { spaceId, agentId: agent.id },
    })) as { sessionId: string };
    const parent = ensured.sessionId;
    const children = [
      await nest(parent, 'First clone', spaceId),
      await nest(parent, 'Second clone', spaceId),
    ];

    for (const method of ['session.delete', 'session.archive']) {
      assert.equal((await remove(method, parent, 'flatten')).reason, 'agent_primary_session');
      assert.equal(stored(children[0])?.parentSessionId, parent);
    }
    const asked = await hub.request<Outcome>('spaceAgentV2.delete', { id: agent.id, spaceId });
    assert.equal(asked.reason, 'has_clones');
    await hub.request('spaceAgentV2.delete', {
      id: agent.id,
      spaceId,
      children: 'flatten',
      confirmed: true,
    });

    const { agents } = await hub.request<{
      agents: {
        id: string;
        handle: string;
        displayName: string;
        sessionId: string | null;
        instructions: string | null;
      }[];
    }>('spaceAgentV2.list', { spaceId });
    const owners = children.map((id) => agents.find((candidate) => candidate.sessionId === id));
    assert.deepEqual(
      owners.map((owner) => owner?.displayName),
      ['First clone', 'Second clone']
    );
    for (const [index, id] of children.entries()) {
      assert.equal(stored(id)?.parentSessionId ?? null, null);
      assert.equal(owners[index]?.instructions, 'Keep the workshop tidy.');
      const provenance = stored(id)?.metadata.promptProvenance;
      assert.equal(provenance?.source, 'flattened_clone');
      assert.equal(provenance?.agentId, owners[index]?.id);
    }
    for (let tries = 0; tries < 80 && created.length < 3; tries++) await Bun.sleep(25);
    for (const id of children) assert(created.includes(id), 'no spaceAgentV2.created for a clone');
    assert(!agents.some((candidate) => candidate.id === agent.id), 'the parent agent remains');
    assert.equal(stored(parent), null);
    evidence.newAgents = owners.map((owner) => owner?.handle);
  } else {
    await assert.rejects(
      hub.request('spaceAgentV2.delete', { id: 'any' }),
      /handler|not found|unknown/i
    );
  }
  evidence.pass = true;
  console.log(`PASS: nested chats detach and follow their parent with Space ${evidence.space}`);
} finally {
  await transport.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/clone-detach.json'), JSON.stringify(evidence, null, 2));
}
