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
  const { id } = await hub.request<{ id: string }>('space.create', { name: 'Workshop', workspacePath });
  assert(id);
  const otherPath = join(run, 'other');
  mkdirSync(otherPath);
  const other = await hub.request<{ id: string }>('space.create', { name: 'Other', workspacePath: otherPath });
  const db = app.db.getDatabase();
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20001)
    INSERT INTO space_agent_memory (space_id, key, content, created_at, updated_at, embedding_status)
    SELECT CASE WHEN i=20001 THEN ? ELSE ? END, 'note-'||i, 'body-'||i, i,
      CASE WHEN i=19999 THEN 20000 ELSE i END, 'ready' FROM n`).run(other.id, id);
  const prepare = db.prepare;
  let mainPageReads = 0;
  db.prepare = function (sql, options) {
    if (/FROM space_agent_memory\s+WHERE space_id = \?\s+ORDER BY updated_at DESC/i.test(sql)) mainPageReads++;
    return prepare.call(this, sql, options);
  };
  type Entry = { key: string; content: string; accessCount: number };
  const page = (offset: number, limit: number) =>
    hub.request<Entry[]>('agentMemory.list', { spaceId: id, offset, limit });
  const start = performance.now();
  try {
    const first = await page(0, 101);
    assert.equal(first.length, 100);
    assert.deepEqual(first.slice(0, 2).map(row => row.key), ['note-19999', 'note-20000']);
    const last = await page(19999, 2);
    assert.equal(last.length, 1);
    assert.equal(last[0].content, 'body-1');
    assert.equal(last[0].accessCount, 0);
  } finally {
    db.prepare = prepare;
  }
  console.log(JSON.stringify({ pageMs: performance.now() - start, mainPageReads }));
  assert.equal(mainPageReads, 0);
} finally {
  await transport.close();
  await app.cleanup();
}
