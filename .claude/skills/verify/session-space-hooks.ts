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
  const { extensions } = (await door('daemon.extensions', {})) as {
    extensions: { id: string }[];
  };
  evidence.spaceExtensionEntries = extensions.filter(({ id }) => id === 'space').length;
  assert.equal(evidence.spaceExtensionEntries, on ? 1 : 0);

  for (const name of ['session.clone.spawn', 'session.clone.return'])
    await assert.rejects(door(name, {}), /unknown operation|not found/i);

  const stray = await plain();
  await app.db.updateSession(stray, { context: { spaceId: 'gone' } });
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
    const member = async () => {
      const sessionId = await app.sessionManager.createSession({
        workspacePath: join(run, 'workspace'),
        spaceId,
        parentSessionId: parent,
        promptProvenance: app.db.getSession(parent)!.metadata.promptProvenance,
        config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off', queryMode: 'manual' },
      });
      app.db
        .getDatabase()
        .prepare('UPDATE spaces SET session_ids = ? WHERE id = ?')
        .run(JSON.stringify([...members(), sessionId]), spaceId);
      return sessionId;
    };
    const first = await member();
    const second = await member();

    for (const [method, id] of [
      ['session.delete', first],
      ['session.archive', second],
    ]) {
      await Bun.sleep(300);
      const before = announced.length;
      if (method === 'session.delete') {
        await app.sessionManager.getCachedSession(id)?.cleanup();
        await app.sessionManager.unregisterSession(id);
        let deletion: Promise<unknown> | undefined;
        await app.sessionManager.getSessionLifecycle().updateIdleWorkspace(id, () => true, async () => {
          deletion = hub.request(method, { sessionId: id, confirmed: true });
          await door('daemon.extensions', {});
          assert.equal(app.sessionManager.getSession(id), null);
        });
        assert(deletion);
        await deletion;
        evidence.deletedDuringUpdate = true;
      } else await hub.request(method, { sessionId: id, confirmed: true });
      for (let tries = 0; tries < 80 && announced.length === before; tries++) await Bun.sleep(25);
      assert(!members().includes(id), `${method} left the session in the Space`);
      assert(announced.slice(before).includes(spaceId), `${method} sent no space.updated`);
    }
    evidence.membersAfter = members().length;
  }
  evidence.pass = true;
  console.log(`PASS: sessions delete and archive with Space ${evidence.space}`);
} finally {
  await transport.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/session-hooks.json'), JSON.stringify(evidence, null, 2));
}
