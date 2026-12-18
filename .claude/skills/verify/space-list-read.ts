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
mkdirSync(join(run, 'workspace'));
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
  const raw = app.db.getDatabase();
  raw
    .prepare(
      `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
       INSERT INTO spaces (id, slug, workspace_path, name, status, created_at, updated_at)
       SELECT 'space-'||i, 'space-'||i, '/synthetic/'||i, 'Space '||i, CASE WHEN i%5=0 THEN 'archived' ELSE 'active' END, i, i FROM n`
    )
    .run();
  const prepare = raw.prepare;
  let mainReads = 0;
  raw.prepare = function (sql, options) {
    if (/FROM spaces( WHERE status|\s+ORDER)/i.test(sql)) mainReads++;
    return prepare.call(this, sql, options);
  };
  try {
    const start = performance.now();
    const spaces = await hub.request<{ id: string }[]>('space.listWithTasks', {
      includeArchived: false,
      summary: true,
    });
    const elapsedMs = performance.now() - start;
    assert.equal(spaces.length, 4000);
    assert.equal(spaces[0].id, 'space-4999');
    console.log(JSON.stringify({ spaces: spaces.length, elapsedMs, mainReads }));
    assert.equal(mainReads, 0);
  } finally {
    raw.prepare = prepare;
  }
} finally {
  await transport.close();
  await app.cleanup();
}
