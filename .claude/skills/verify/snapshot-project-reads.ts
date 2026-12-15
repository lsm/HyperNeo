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
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1001)
    INSERT INTO neo_concerns(id,title,summary,context,revision,created_at,updated_at)
    SELECT 'p-'||i,'Project '||i,'',printf('%02048d',i),1,i,i FROM n;
    INSERT INTO neo_project_merges(source_id,target_id,merged_at) VALUES('p-1001','p-1',1);
    INSERT INTO neo_project_workspaces(alias,project_id)
    SELECT 'repository:github.com/synthetic/'||id,id FROM neo_concerns WHERE id!='p-1001';
    INSERT INTO neo_project_workspaces(alias,project_id)
    VALUES('folder:fixture'||char(0)||'project-folder','p-1')`);
  const prepare = db.prepare;
  let direct = 0;
  db.prepare = new Proxy(prepare, {
    apply(target, receiver, args) {
      if (/FROM neo_(concerns|project_merges|project_workspaces)\b/i.test(String(args[0]))) direct++;
      return Reflect.apply(target, receiver, args);
    },
  });
  for (const projectId of [undefined, 'p-1001']) {
    const start = performance.now();
    const snapshot = await hub.request<{
      projects: { id: string; repository?: string; folders?: {folder:string}[] }[];
      projectRedirects: {sourceId:string;targetId:string}[];
    }>('operation.invoke', {name:'neo.snapshot', input:{projectId}});
    console.log(JSON.stringify({scope:projectId ?? 'all', elapsedMs:performance.now()-start, count:snapshot.projects?.length, direct}));
    assert.equal(snapshot.projects.length, projectId ? 1 : 1000);
    const project = snapshot.projects.find(item => item.id === 'p-1');
    assert.equal(project?.repository,'synthetic/p-1');
    assert.equal(project?.folders?.[0].folder,'project-folder');
    assert.deepEqual(snapshot.projectRedirects,[{sourceId:'p-1001',targetId:'p-1'}]);
  }
  db.prepare = prepare;
  assert.equal(direct,0);
} finally {
  await transport.close();
  await app.cleanup();
}
