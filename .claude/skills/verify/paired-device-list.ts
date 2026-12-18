import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { DevicePairingRepository } from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';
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
let transport: WebSocketClientTransport | undefined;
try {
  await app.jobProcessor.stop();
  const base = `http://127.0.0.1:${app.server.port}`;
  const db = app.db.getDatabase();
  const repo = new DevicePairingRepository(db);
  const bootstrap = repo.createCode('human', 'Synthetic trusted client', true, Date.now());
  const paired = await fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: bootstrap.code, name: 'Synthetic trusted client' }) });
  assert.equal(paired.status, 200);
  const trusted = await paired.json() as { credential: string };
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({ url: `${base.replace('http:', 'ws:')}/ws`, autoReconnect: false, createSocket: (url) => new WebSocket(url, { headers: { authorization: `Bearer ${trusted.credential}` } }) });
  hub.registerTransport(transport); await transport.initialize();
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO paired_devices (id, name, kind, secret_hash, created_at, revoked_at)
    SELECT 'fixture-'||i, 'Device '||i, 'human', 'synthetic-'||i, i, CASE WHEN i=1 THEN 2 END FROM n`).run();
  const prepare = db.prepare;
  let mainReads = 0;
  db.prepare = function (sql, options) {
    if (/FROM paired_devices ORDER BY/i.test(sql)) mainReads++;
    return prepare.call(this, sql, options);
  };
  type Device = { id: string; current: boolean; name: string; revokedAt: number | null };
  const start = performance.now();
  try {
    const result = await hub.request<{ ok: boolean; devices: Device[] }>('operation.invoke', {
      name: 'device.list', input: {},
    });
    const listMs = performance.now() - start;
    assert.equal(result.ok, true);
    const { devices } = result;
    const fixtures = devices.filter(device => device.id.startsWith('fixture-'));
    assert.equal(fixtures.length, 20000);
    assert.equal(fixtures[0].id, 'fixture-1');
    assert.equal(fixtures[0].revokedAt, 2);
    assert.deepEqual(devices.filter(device => device.current).map(device => device.name), ['Synthetic trusted client']);
    console.log(JSON.stringify({ listMs, count: fixtures.length, mainReads }));
    assert.equal(mainReads, 0);
  } finally {
    db.prepare = prepare;
  }
} finally {
  await transport?.close();
  await app.cleanup();
}
