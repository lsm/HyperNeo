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
  const db = app.db.getDatabase();
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20001)
    INSERT INTO mcp_audit_log (id, timestamp, tool_name, space_id, session_id, task_id)
    SELECT 'entry-'||i, i, 'example', CASE WHEN i=20001 THEN 'other' ELSE ? END,
      'session-'||(i%2), 'task-'||(i%3) FROM n`).run(id);
  const prepare = db.prepare;
  let mainAuditReads = 0;
  db.prepare = function (sql, options) {
    if (/FROM mcp_audit_log/i.test(sql)) mainAuditReads++;
    return prepare.call(this, sql, options);
  };
  type Page = { ok: boolean; total: number; entries: { id: string }[]; hasMore: boolean };
  const list = (filters: object) =>
    hub.request<Page>('operation.invoke', {
      name: 'space.audit.list', input: { spaceId: id, limit: 1, ...filters },
    });
  const start = performance.now();
  try {
    const all = await list({ offset: 1 });
    assert.equal(all.ok, true);
    assert.equal(all.total, 20000);
    assert.equal(all.entries[0].id, 'entry-19999');
    assert.equal(all.hasMore, true);
    const session = await list({ sessionId: 'session-1', offset: 9999 });
    assert.equal(session.total, 10000);
    assert.equal(session.entries[0].id, 'entry-1');
    assert.equal(session.hasMore, false);
    const task = await list({ taskId: 'task-0', sessionId: 'session-1' });
    assert.equal(task.total, 6666);
    assert.equal(task.entries[0].id, 'entry-19998');
  } finally {
    db.prepare = prepare;
  }
  console.log(JSON.stringify({ auditMs: performance.now() - start, mainAuditReads }));
  assert.equal(mainAuditReads, 0);
} finally {
  await transport.close();
  await app.cleanup();
}
