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
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20002)
    INSERT INTO space_tasks (id, space_id, task_number, title, status, created_at, updated_at)
    SELECT 'task-'||i, ?, i, 'Task '||i, CASE i WHEN 1 THEN 'open' WHEN 2 THEN 'done' ELSE 'archived' END, i, i FROM n`).run(id);
  const prepare = db.prepare;
  let mainTaskReads = 0;
  db.prepare = function (sql, options) {
    if (/FROM (space_tasks|space_workflow_runs|direct_task_execution_attempts)\b/i.test(sql)) mainTaskReads++;
    return prepare.call(this, sql, options);
  };
  type Row = { id: string; tasks: { id: string }[]; archivedTaskCount: number };
  const start = performance.now();
  try {
    const overview = await hub.request<Row>('space.overview', { id });
    assert.equal(overview.archivedTaskCount, 20000);
    assert.deepEqual(overview.tasks.map(t => t.id), ['task-2', 'task-1']);
    const list = await hub.request<Row[]>('space.listWithTasks', { summary: true });
    assert.deepEqual(list.find(space => space.id === id)?.tasks.map(t => t.id), ['task-1']);
    assert.deepEqual(list.find(space => space.id === other.id)?.tasks, []);
  } finally {
    db.prepare = prepare;
  }
  console.log(JSON.stringify({ elapsedMs: performance.now() - start, mainTaskReads }));
  assert.equal(mainTaskReads, 0, 'Read Space tasks and runs in the worker');
} finally {
  await transport.close();
  await app.cleanup();
}
