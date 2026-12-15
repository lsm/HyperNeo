import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { neoTodoReads } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
await app.jobProcessor.stop();
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (socketUrl) => createLocalSocket(socketUrl, join(run, 'data/local-rpc.credential')),
});
const hub = new MessageHub({ defaultSessionId: 'global' });
hub.registerTransport(transport);
try {
  assert.notEqual(app.server.port, 8399);
  await transport.initialize();
  const db = app.db.getDatabase();
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO neo_matters(id,session_id,title,request,status,created_at,updated_at)
      SELECT 'ask-'||i,'synthetic','Ask '||i,'Test',CASE WHEN i<=500 THEN 'open' ELSE 'done' END,i,i FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO neo_todos(id,matter_id,position,title,done_when,state,depends_on,created_at,updated_at)
      SELECT 'todo-'||i,'ask-'||((i-1)%5000+1),(i-1)/5000,'Todo '||i,'Done',
        CASE WHEN i<=500 THEN 'todo' WHEN i=5001 OR i>15500 THEN 'removed' ELSE 'done' END,
        CASE WHEN i=1 THEN '["todo-5001"]' ELSE '[]' END,i,i FROM n`);
  const times = [];
  for (const mode of ['first', 'repeat']) {
    const start = performance.now();
    const awaiting = await app.db.gateway.call(neoTodoReads, 'listAwaitingNeoDecision');
    const readMs = performance.now() - start;
    const at = performance.now();
    const snapshot = await hub.request<{neoUnhandled: number}>('operation.invoke', { name: 'neo.snapshot', input: {} });
    const rpcMs = performance.now() - at;
    console.log(JSON.stringify({mode, readMs, rpcMs, count: awaiting.length, unhandled: snapshot.neoUnhandled}));
    assert.deepEqual(awaiting.map(todo => todo.id), ['todo-1']);
    assert.equal(snapshot.neoUnhandled, 1);
    times.push(readMs, rpcMs);
  }
  assert(Math.max(...times) < 250, 'Snapshot or decision lookup exceeded 250 ms');
} finally {
  await transport.close();
  await app.cleanup();
}
