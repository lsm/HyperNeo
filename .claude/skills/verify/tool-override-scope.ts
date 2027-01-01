import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Session, SessionMcpListResponse } from '../../../packages/shared/src/mod.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv[2]);
const on = process.env.HYPERNEO_SPACE === 'on';
assert(['on', 'off'].includes(process.env.HYPERNEO_SPACE ?? ''));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const name of ['home', 'workspace', 'evidence']) mkdirSync(join(run, name), { recursive: true });
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');

const evidence: Record<string, unknown> = { space: process.env.HYPERNEO_SPACE };
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
try {
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  const { server } = await hub.request<{ server: { id: string } }>('mcp.registry.create', { name: 'scope-fixture', sourceType: 'stdio', command: 'not-executed', enabled: false });
  const newSession = async () =>
    (await hub.request<{ sessionId: string }>('session.create', { workspacePath: join(run, 'workspace'), config: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off', queryMode: 'manual' } })).sessionId;
  const entry = async (sessionId: string) =>
    (await hub.request<SessionMcpListResponse>('session.mcp.list', { sessionId })).entries.find((row) => row.server.id === server.id)!;

  const sessionId = await newSession();
  for (const selected of [true, false]) {
    const result = await hub.request<{ ok: boolean }>('operation.invoke', { name: 'session.tools.setChoice', input: { sessionId, key: `mcp:${server.id}`, selected } });
    assert(result.ok);
    const { session } = await hub.request<{ session: Session }>('session.get', { sessionId });
    assert.equal(session.config.toolSelection?.choices[`mcp:${server.id}`]?.selected, selected);
  }
  evidence.sessionChoice = true;

  for (const method of ['mcp.enablement.setOverride', 'mcp.enablement.clearOverride'])
    await assert.rejects(hub.request(method, { scopeType: 'space', scopeId: 'any', serverId: server.id, enabled: true }), /Unsupported scopeType: space/);
  assert.deepEqual(app.db.mcpEnablement.listForScope('space', 'any'), []);
  evidence.spaceScopeRefused = true;

  if (on) {
    const space = await hub.request<{ id: string }>('space.create', { name: 'Workshop', workspacePath: join(run, 'workspace') });
    const member = await newSession();
    app.db.updateSession(member, { context: { spaceId: space.id } });
    await hub.request('space.mcp.setEnabled', { spaceId: space.id, serverId: server.id, enabled: true });
    assert.deepEqual([(await entry(member)).enabled, (await entry(member)).source], [true, 'space']);
    await hub.request('space.mcp.clearOverride', { spaceId: space.id, serverId: server.id });
    assert.equal((await entry(member)).source, 'registry');
    await assert.rejects(hub.request('space.mcp.setEnabled', { spaceId: 'missing', serverId: server.id, enabled: true }), /Space not found: missing/);
    evidence.spaceRequests = true;
  } else {
    await assert.rejects(hub.request('space.mcp.setEnabled', { spaceId: 'any', serverId: server.id, enabled: true }), /No handler/);
    evidence.spaceRequestsAbsent = true;
  }
  evidence.pass = true;
  console.log(`PASS tool override scope, Space ${process.env.HYPERNEO_SPACE}`);
} finally {
  await transport.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/tool-override-scope.json'), JSON.stringify(evidence, null, 2));
}
process.exit(0);
