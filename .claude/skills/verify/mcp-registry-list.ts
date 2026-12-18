import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const workspacePath = join(run, 'workspace');
mkdirSync(workspacePath);
const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
try {
  await app.jobProcessor.stop();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  const db = app.db.getDatabase();
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO app_mcp_servers (id, name, source_type, args, enabled, created_at)
    SELECT 'fixture-'||i, 'fixture-'||i, 'stdio', '["example"]', 0, NULLIF(20001-i, 20000)
    FROM n`).run();
  const prepare = db.prepare;
  let mainRegistryReads = 0;
  db.prepare = function (sql, options) {
    if (/FROM app_mcp_servers/i.test(sql)) mainRegistryReads++;
    return prepare.call(this, sql, options);
  };
  type Server = { id: string; enabled: boolean; args?: string[] };
  const start = performance.now();
  try {
    const { servers } = await hub.request<{ servers: Server[] }>('mcp.registry.list', {});
    const registryMs = performance.now() - start;
    const rows = servers.filter(server => server.id.startsWith('fixture-'));
    assert.equal(rows.length, 20000);
    assert.equal(rows[0].id, 'fixture-20000');
    assert.equal(rows.at(-1)?.id, 'fixture-1');
    assert.equal(rows[0].enabled, false);
    assert.deepEqual(rows[0].args, ['example']);
    console.log(JSON.stringify({ registryMs, count: rows.length, mainRegistryReads }));
    assert.equal(mainRegistryReads, 0);
  } finally {
    db.prepare = prepare;
  }
} finally {
  await transport.close();
  await app.cleanup();
}
