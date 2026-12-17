import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  db.exec(`INSERT INTO neo_concerns (id, title, summary, context, revision, created_at, updated_at)
    VALUES ('archive','Archive','','',1,1,2), ('empty','Empty','','',1,1,1);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO neo_project_workspaces (alias, project_id)
    SELECT 'folder:remote'||char(0)||'history-'||i, 'archive' FROM n`);
  const folder = join(run, 'archive');
  db.prepare("INSERT INTO neo_project_workspaces (alias, project_id) VALUES (?, 'archive')").run(`folder:${hostname()}\0${folder}`);
  db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata)
    VALUES ('session','Synthetic',?,'2026-01-01','2026-01-01','active','{}','{}')`).run(folder);
  const prepare = db.prepare;
  let mainReads = 0;
  db.prepare = function (sql, options) {
    if (sql.includes('FROM neo_concerns') || sql.includes('FROM neo_project_workspaces')) mainReads++;
    return prepare.call(this, sql, options);
  };
  const start = performance.now();
  const result = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.projects.list', {}, { source: 'rpc', principal: 'local' });
  db.prepare = prepare;
  console.log(JSON.stringify({ listMs: performance.now() - start, mainReads }));
  assert.equal(result.kind, 'completed');
  const { projects } = result.value as { projects: { id: string }[] };
  assert.deepEqual(projects.filter(p => ['archive','empty'].includes(p.id)), [
    {id:'archive', name:'Archive', folders:[folder], updatedAt:2, hasSessions:true, unknownWork:true, isProtected:false},
    {id:'empty', name:'Empty', folders:[], updatedAt:1, hasSessions:false, unknownWork:false, isProtected:false},
  ]);
  assert.equal(mainReads, 0, 'Reuse project and folder reads from the worker');
  console.log('PASS: 20,000 remote aliases, one local session and one empty project');
} finally {
  await app.cleanup();
}
