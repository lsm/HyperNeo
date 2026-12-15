import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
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
  const root = 'neo:00000000-0000-4000-8000-00000000a777';
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO sessions(id,title,workspace_path,created_at,last_active_at,status,config,metadata,processing_state)
    SELECT CASE WHEN i=0 THEN '${root}' ELSE 'worker-'||i END,'Synthetic','synthetic','now','now',
      'active','{}','{}','{"status":"processing"}' FROM n;
    INSERT INTO neo_session_bindings(session_id,kind)
    SELECT id,CASE WHEN id='${root}' THEN 'neo' ELSE 'worker' END FROM sessions
    WHERE id='${root}' OR id LIKE 'worker-%'`);
  const prepare = db.prepare;
  let direct = 0;
  db.prepare = new Proxy(prepare, {
    apply(target, receiver, args) {
      if (String(args[0]).includes('FROM neo_session_bindings b') && String(args[0]).includes('processing_state')) direct++;
      return Reflect.apply(target, receiver, args);
    },
  });
  for (const status of ['processing', 'idle']) {
    db.prepare('UPDATE sessions SET processing_state = ? WHERE id = ?').run(JSON.stringify({status}), root);
    const start = performance.now();
    const snapshot = await hub.request<{working: {sessionId:string;status:string}[]}>(
      'operation.invoke', {name:'neo.snapshot', input:{}}
    );
    console.log(JSON.stringify({status, elapsedMs:performance.now()-start, count:snapshot.working?.length, direct}));
    assert.deepEqual(snapshot.working.map(item => [item.sessionId, item.status]), status === 'idle' ? [] : [[root,status]]);
  }
  const events: string[][] = [];
  hub.onEvent<{ working: { status: string }[] }>('neo.working', ({ working }) => {
    events.push(working.map(item => item.status));
  });
  const start = performance.now();
  for (const status of ['processing', 'processing', 'queued'] as const) {
    const processingState = { status, messageId: 'synthetic', phase: 'thinking' as const };
    db.prepare('UPDATE sessions SET processing_state = ? WHERE id = ?').run(JSON.stringify(processingState), root);
    await app.internalEventBus.publish('session.updated', {
      sessionId: root, source: 'processing-state', processingState,
    });
  }
  db.prepare('DELETE FROM sessions WHERE id = ?').run(root);
  await app.internalEventBus.publish('session.deleted', { sessionId: root });
  await hub.request('system.health', {});
  console.log(JSON.stringify({events, elapsedMs: performance.now() - start, direct}));
  assert.deepEqual(events, [['processing'], ['queued'], []]);
  db.prepare = prepare;
  assert.equal(direct,0);
} finally {
  await transport.close();
  await app.cleanup();
}
