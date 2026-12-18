import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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
  db.exec(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata)
    VALUES ('target','Synthetic','work','2026-01-01','2026-01-01','active','{}','{}');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO sdk_messages(id,session_id,message_type,sdk_message,timestamp,sdk_uuid,send_status)
    SELECT 'input-'||i,'target','user','{"message":{"content":"Synthetic"}}','2026-01-01','msg-'||i,
      CASE WHEN i=20000 THEN 'failed' ELSE 'consumed' END FROM n`);
  const put = db.prepare("INSERT INTO job_queue(id,queue,status,payload,priority,max_retries,retry_count,run_at,created_at,error) VALUES(?,?,?,?,0,3,0,1,1,?)");
  const to = { sessionId: 'target' };
  put.run('note', 'neo_notes', 'completed', JSON.stringify({ to, messageUuid: 'note', neoBatchUuid: 'msg-19999' }), null);
  put.run('pending', 'neo_notes', 'pending', JSON.stringify({ to, messageUuid: 'pending' }), null);
  put.run('dead', 'mailbox', 'dead', JSON.stringify({ to, messageUuid: 'dead' }), 'expired');
  put.run('failure', 'message_delivery', 'dead', JSON.stringify({ sessionId: 'target', messageUuid: 'msg-20000' }), 'delivery failed');
  const prepare = db.prepare;
  let mainReads = 0;
  db.prepare = function (sql, options) {
    if (sql.includes('ORDER BY created_at DESC, rowid DESC LIMIT 1') || sql.includes("message_type = 'user' AND sdk_uuid")) mainReads++;
    return prepare.call(this, sql, options);
  };
  const start = performance.now();
  for (const [messageId, expected] of [
    ['msg-1', { status: 'delivered' }],
    ['note', { status: 'delivered' }],
    ['pending', { status: 'queued' }],
    ['dead', { status: 'failed', reason: 'expired' }],
    ['msg-20000', { status: 'failed', reason: 'delivery failed' }],
    ['missing', { status: 'unknown' }],
  ] as const) {
    const result = await invokeOperation(app.sessionManager.getOperationRegistry(), 'message.status',
      { sessionId: 'target', messageId }, { source: 'rpc', principal: 'local' });
    assert.equal(result.kind, 'completed');
    assert.deepEqual(result.value, expected, messageId);
  }
  db.prepare = prepare;
  console.log(JSON.stringify({ sixReceiptsMs: performance.now() - start, mainReads }));
  assert.equal(mainReads, 0, 'Read delivery evidence in the worker');
} finally {
  await app.cleanup();
}
