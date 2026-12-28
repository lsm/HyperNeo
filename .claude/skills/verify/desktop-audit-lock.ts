import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createDesktopCallOperation } from '../../../packages/daemon/src/lib/desktop/call-operation.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { bindGateway, DbGateway } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { createNeoPackPreferencesTable } from '../../../packages/daemon/src/storage/schema/m426-neo-pack-preferences.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { fixtureEndpoint } from '../../../packages/daemon/tests/unit/1-core/desktop/fixture-endpoint.ts';

const root = process.env.HYPERNEO_DATA_DIR!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(root, join(process.env.HOME!, 'data'));
mkdirSync(root);
mkdirSync(join(root, 'desktop'));
const path = join(root, 'audit.db');
assert.equal(path, process.env.DB_PATH);
const db = new Database(path);
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000');
db.exec(`CREATE TABLE neo_matters(id TEXT, status TEXT, desktop_apps TEXT, session_id TEXT);
    CREATE TABLE neo_todos(id TEXT, matter_id TEXT, title TEXT, state TEXT, approved_at INTEGER, named TEXT, desktop_apps TEXT DEFAULT '[{"bundleId":"org.example.app","name":"app"}]');
    CREATE TABLE neo_todo_sessions(todo_id TEXT, ref TEXT);
    CREATE TABLE mcp_audit_log(id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, agent_name TEXT, session_id TEXT, tool_name TEXT NOT NULL, params_summary TEXT, space_id TEXT, task_id TEXT, workflow_run_id TEXT);
    INSERT INTO neo_matters(id, status, desktop_apps) VALUES('ask','open','[{"bundleId":"org.example.app","name":"app","seen":"all"}]');
    INSERT INTO neo_todos(id, matter_id, title, state, approved_at, named) VALUES('todo','ask','Synthetic action','doing',1,'{"desktopControl":true}');
    INSERT INTO neo_todo_sessions VALUES('todo','{"adapter":"hyperneo","id":"worker-a"}');`);
createNeoPackPreferencesTable(db);
const gateway = new DbGateway(path, null);
bindGateway(db, gateway);
const server = createServer(socket => {
  let line = '';
  socket.on('data', chunk => {
    line += chunk;
    if (!line.includes('\n')) return;
    const request = JSON.parse(line);
    const result = request.action === 'build'
      ? { version: '1', commit: '0'.repeat(40), features: [] }
      : { call_id: request.callId, bundle_id: 'org.example.app', class: 'pointer',
          decision: 'allowed', reason: null, dispatched: true };
    socket.end(JSON.stringify({ ok: true, result }) + '\n');
  });
});
server.listen(fixtureEndpoint(root));
await once(server, 'listening');
const registry = createOperationRegistry([createDesktopCallOperation(db, {
  dataDir: root, getSession: () => ({ workspacePath: root, status: 'active' }),
})]);
const call = () => invokeOperation(registry, 'desktop.call',
  { tool: 'click', args: { pid: 123, window_id: 7 } },
  { source: 'mcp', role: 'universal_read', sessionId: 'worker-a', agentName: 'worker', spaceId: 'space' });
try {
  assert.equal((await call()).kind, 'completed');
  db.exec('DELETE FROM mcp_audit_log');
  const lock = spawn('python3', ['-c', `
import sqlite3, sys, time
db = sqlite3.connect(sys.argv[1])
db.execute("BEGIN IMMEDIATE")
print("locked", flush=True)
time.sleep(2)
db.commit()
`, path], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(lock, 'exit');
  assert.equal(String((await once(lock.stdout, 'data'))[0]).trim(), 'locked');
  const start = performance.now();
  let last = start, gap = 0;
  const tick = () => {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
  };
  const timer = setInterval(tick, 10);
  const result = await call();
  tick();
  clearInterval(timer);
  const elapsed = last - start;
  const rows = db.prepare("SELECT * FROM mcp_audit_log WHERE tool_name='desktop.call' AND agent_name='worker' AND space_id='space'").all();
  assert.equal((await exited)[0], 0);
  db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON mcp_audit_log BEGIN SELECT RAISE(ABORT, 'audit refused'); END");
  const failed = await call();
  console.log({ elapsedMs: Math.round(elapsed), maxGapMs: Math.round(gap), rows: rows.length, result, failed });
  assert.equal(result.kind, 'completed');
  assert.equal(rows.length, 1);
  assert.equal(failed.kind, 'failed');
  assert.match(failed.message, /audit refused/);
  assert(elapsed >= 1800 && gap < 250);
} finally {
  server.close();
  await gateway.close();
  db.close();
}
