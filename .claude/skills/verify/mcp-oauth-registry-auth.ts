import assert from 'node:assert/strict';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport, type AppMcpServer } from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const run = resolve(process.argv.at(-1) ?? '');
const data = join(run, 'data');
const workspace = join(run, 'workspace');
const dbPath = join(data, 'daemon.db');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(!existsSync(data));
for (const dir of ['workspace', 'evidence']) mkdirSync(join(run, dir));

const config = {
  ...getConfig({ host: '127.0.0.1', port: 0, dbPath, workspaceRoot: workspace }),
  disableWorktrees: true,
};

async function withDaemon<T>(
  drive: (hub: MessageHub, db: Database) => Promise<T>
): Promise<T> {
  const app = await createDaemonApp({ config, verbose: false });
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (url) => createLocalSocket(url, join(data, 'local-rpc.credential')),
  });
  try {
    await app.jobProcessor.stop();
    hub.registerTransport(transport);
    await transport.initialize();
    return await drive(hub, app.db.getDatabase());
  } finally {
    await transport.close();
    await app.cleanup();
  }
}

const list = async (hub: MessageHub) =>
  (await hub.request<{ servers: AppMcpServer[] }>('mcp.registry.list', {})).servers;
const oldUrl = 'https://original.example.test/mcp';
const newUrl = 'https://changed.example.test/mcp';
const file = join(workspace, '.mcp.json');
const write = (url: string) =>
  writeFileSync(
    file,
    JSON.stringify({ mcpServers: { remote: { type: 'http', url, description: url } } })
  );
const auth = { kind: 'oauth', preset: 'synthetic', generation: 1, active: false };
const evidence: Record<string, unknown> = { testedHead: process.argv[3] };

try {
  const legacy = await withDaemon(async (hub) => {
    const { server } = await hub.request<{ server: AppMcpServer }>('mcp.registry.create', {
      name: 'legacy-proof',
      sourceType: 'http',
      url: oldUrl,
      enabled: false,
    });
    return server;
  });

  await withDaemon(async (hub, db) => {
    assert.deepEqual((await list(hub)).find(({ id }) => id === legacy.id), legacy);
    const refresh = () => hub.request('workspace.add', { path: workspace });
    write(oldUrl);
    await refresh();
    const imported = (await list(hub)).find(({ sourcePath }) => sourcePath === file);
    assert(imported);
    db.prepare('UPDATE app_mcp_servers SET auth = ? WHERE id = ?').run(
      JSON.stringify(auth),
      imported.id
    );
    const read = async () => (await list(hub)).find(({ id }) => id === imported.id);
    const before = await read();
    write(newUrl);
    await refresh();
    evidence.importRetargetRefused = (await read())?.url === oldUrl;
    unlinkSync(file);
    await refresh();
    evidence.importPruneRefused = Boolean(await read());
    assert.deepEqual(before?.auth, auth);
    assert.deepEqual(await read(), before);
    assert.deepEqual(await hub.request('mcp.registry.delete', { id: legacy.id }), { success: true });
    evidence.plainDeleteAccepted = !(await list(hub)).some(({ id }) => id === legacy.id);
    assert(evidence.plainDeleteAccepted);
  });

  await withDaemon(async (hub, db) => {
    assert.deepEqual((await list(hub)).find(({ sourcePath }) => sourcePath === file)?.auth, auth);
    evidence.restartRetainedAuth = true;
    const imported = (await list(hub)).find(({ sourcePath }) => sourcePath === file);
    assert(imported);
    assert.deepEqual(await hub.request('mcp.registry.delete', { id: imported.id }), { success: true });
    evidence.oauthDeleteRemoved = !(await list(hub)).some(({ id }) => id === imported.id);
    assert(evidence.oauthDeleteRemoved);
  });
  evidence.pass = true;
  console.log('PASS: OAuth import retarget refused, plain delete accepted, OAuth delete removed after restart');
} finally {
  writeFileSync(join(run, 'evidence/mcp-oauth-registry-auth.json'), JSON.stringify(evidence, null, 2));
}
