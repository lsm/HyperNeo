import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const name of ['home', 'workspace', 'evidence']) mkdirSync(join(run, name), { recursive: true });
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: InstanceType<typeof WebSocketClientTransport> | undefined;
try {
  app = await createDaemonApp({ config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }),
    disableWorktrees: true, disableGoalProcessing: true,
  }, verbose: false });
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false });
  hub.registerTransport(transport);
  await transport.initialize();
  const raw = app.db.getDatabase();
  raw.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO paired_devices (id, name, kind, secret_hash, created_at)
    SELECT 'fixture-'||i, 'Device '||i, 'human', 'synthetic-'||i, i FROM n`).run();
  raw.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<500)
    INSERT INTO unpaired_connections (client, host, credential_rejected, count, first_seen_at, last_seen_at)
    SELECT 'native', 'fixture-'||i, i%2, i, 1, (i+1)/2 FROM n`).run();
  raw.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<500)
    INSERT INTO would_refuse_requests (reason, kind, host, count, first_seen_at, last_seen_at)
    SELECT CASE WHEN i%2 THEN 'origin_not_allowed' ELSE 'host_not_allowed' END,
      'http', 'fixture-'||i, i, 1, (i+1)/2 FROM n`).run();
  let requestReads = 0;
  const prepare = raw.prepare;
  let mainReads = 0;
  raw.prepare = function (sql, options) {
    if (/FROM unpaired_connections ORDER BY/i.test(sql)) mainReads++;
    if (/FROM would_refuse_requests ORDER BY/i.test(sql)) requestReads++;
    return prepare.call(this, sql, options);
  };
  try {
    type Entry = { host: string; count: number; credentialRejected: boolean };
    const start = performance.now();
    const result = await hub.request<{ ok: boolean; connections: Entry[] }>('operation.invoke', {
      name: 'device.unpaired.list', input: {},
    });
    const listMs = performance.now() - start;
    assert.equal(result.ok, true);
    const { connections } = result;
    assert.equal(connections.length, 500);
    connections.forEach((row, index) => {
      assert.equal(row.host, 'fixture-' + (500 - index));
      assert.equal(row.count, 500 - index);
      assert.equal(row.credentialRejected, index % 2 === 1);
    });
    console.log(JSON.stringify({ count: connections.length, listMs, mainReads }));
    assert.equal(mainReads, 0);
    type RequestEntry = { host: string; count: number; reason: string };
    const requestStart = performance.now();
    const history = await hub.request<{ ok: boolean; requests: RequestEntry[] }>('operation.invoke', {
      name: 'device.would_refuse.list', input: {},
    });
    const requestMs = performance.now() - requestStart;
    assert.equal(history.ok, true);
    assert.equal(history.requests.length, 500);
    history.requests.forEach((row, index) => {
      assert.equal(row.host, 'fixture-' + (500 - index));
      assert.equal(row.count, 500 - index);
      assert.equal(row.reason, index % 2 ? 'origin_not_allowed' : 'host_not_allowed');
    });
    console.log(JSON.stringify({ count: history.requests.length, requestMs, requestReads }));
    assert.equal(requestReads, 0);
  } finally {
    raw.prepare = prepare;
  }
} finally {
  await transport?.close();
  await app?.cleanup();
}
