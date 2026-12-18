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
  const sessionId = 'fixture-session';
  const spaceId = 'fixture-space';
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO sessions(id,title,workspace_path,session_context,created_at,last_active_at,status,config,metadata)
    VALUES (?, 'Fixture', ?, ?, ?, ?, 'active', '{}', '{}')`)
    .run(sessionId, workspacePath, JSON.stringify({ spaceId }), now, now);
  app.db.mcpEnablement.setOverride('space', spaceId, 'fixture-1', true);
  app.db.mcpEnablement.setOverride('session', sessionId, 'fixture-1', false);
  app.db.mcpEnablement.setOverride('space', spaceId, 'fixture-2', true);
  app.db.mcpEnablement.setOverride('session', 'other', 'fixture-3', true);
  const prepare = db.prepare;
  let mainReads = 0;
  db.prepare = function (sql, options) {
    if (/FROM (sessions WHERE id = |app_mcp_servers|mcp_enablement)/i.test(sql)) mainReads++;
    return prepare.call(this, sql, options);
  };
  type Entry = { server: { id: string }; source: string; enabled: boolean };
  const start = performance.now();
  try {
    const { entries } = await hub.request<{ entries: Entry[] }>('session.mcp.list', { sessionId });
    const sessionMs = performance.now() - start;
    const rows = entries.filter(row => row.server.id.startsWith('fixture-'));
    assert.equal(rows.length, 20000);
    assert.deepEqual(rows.slice(-3).map(row => [row.server.id, row.source, row.enabled]), [
      ['fixture-3', 'registry', false],
      ['fixture-2', 'space', true],
      ['fixture-1', 'session', false],
    ]);
    console.log(JSON.stringify({ sessionMs, count: rows.length, mainReads }));
    assert.equal(mainReads, 0);
    await assert.rejects(hub.request('session.mcp.list', { sessionId: 'missing' }), /Session not found/);
  } finally {
    db.prepare = prepare;
  }
} finally {
  await transport.close();
  await app.cleanup();
}
