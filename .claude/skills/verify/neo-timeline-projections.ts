import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readMessageFacts, readNeoMessageStatuses } from '../../../packages/daemon/src/lib/neo/message-status.ts';
import { gatewayFor } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { neoTimelinePageReads } from '../../../packages/daemon/src/storage/repositories/neo-timeline-page.ts';
import { runMigrations } from '../../../packages/daemon/src/storage/schema/index.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import {
  seedTimelineProjections,
  timelineConversationId as conversationId,
  timelineId,
} from '../../../packages/daemon/tests/unit/4-space-storage/storage/neo-timeline-projection-fixture.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);

const dbPath = join(run, 'data/daemon.db');
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath }),
    disableWorktrees: true,
  },
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  db.run('INSERT INTO neo_conversation VALUES (1, ?, 0)', conversationId);
  const { retryId } = seedTimelineProjections(db);
  const size = 100_000;
  const numbers = `WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < ${size})`;
  const index = 'idx_neo_conversation_asks_retry_of';
  db.exec(`DROP INDEX ${index}`);
  db.run("DELETE FROM migration_markers WHERE key = 'migration_592'");
  db.transaction(() => {
    db.run(`${numbers} INSERT INTO neo_publications (conversation_id, publication_id, payload_json, created_at)
      SELECT ?1, id, json_object('conversationId', ?1, 'publicationId', id, 'shortText', 'Synthetic reply',
        'fullText', 'Synthetic reply', 'replyTo', json_array(id, ?2), 'workOn', json('true')),
        '2029-01-01T00:00:00.000Z'
      FROM (SELECT printf('20000000-0000-4000-8000-%012d', n) AS id FROM numbers)`, conversationId, timelineId(7));
    db.run(`${numbers} INSERT INTO neo_conversation_asks (conversation_id, request_id, payload_json, created_at)
      SELECT ?1, id, json_object('conversationId', ?1, 'requestId', id, 'retryOf', original,
        'askOrigin', json_object('sessionId', 'neo:' || ?1, 'messageId', id), 'content', 'Synthetic ask'),
        '2029-01-01T00:00:00.000Z'
      FROM (SELECT printf('20000000-0000-4000-8000-%012d', n) AS id,
        printf('30000000-0000-4000-8000-%012d', n) AS original FROM numbers)`, conversationId);
  }, 'immediate')();
  const otherWriter = new Database(dbPath);
  let indexBuildMs: number;
  const started = performance.now();
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const buildStarted = performance.now();
      runMigrations(db, () => {});
      indexBuildMs = performance.now() - buildStarted;
      assert.throws(() => otherWriter.exec('BEGIN IMMEDIATE'), { code: 'SQLITE_BUSY' });
      db.exec('COMMIT');
    } catch (error) {
      if (db.inTransaction) db.exec('ROLLBACK');
      throw error;
    }
    otherWriter.exec('BEGIN IMMEDIATE');
    otherWriter.exec('ROLLBACK');
  } finally {
    otherWriter.close();
  }
  const writerLockMs = performance.now() - started;
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM neo_conversation_asks').get() as { n: number }).n, size + 10);

  const gateway = gatewayFor(db);
  const plan: string[] = [];
  let statements = 0;
  const reader = new neoTimelinePageReads.Repository({
    prepare(sql: string) {
      return { all(...args: (string | number | null)[]) {
        statements++;
        plan.push(...(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[])
          .map(({ detail }) => detail));
        return db.prepare(sql).all(...args);
      } };
    },
  } as unknown as Database);
  const input = { conversationId, limit: 9 };
  const head = await gateway.call(neoTimelinePageReads, 'page', input);
  assert.deepEqual(head, reader.page(input));
  assert.equal(statements, 1);
  assert(plan.some((detail) => detail.includes('COVERING INDEX idx_neo_publications_replies (conversation_id=?)')));
  assert(
    plan.some((detail) => detail.includes(index) && detail.includes('conversation_id=?') && detail.includes('<expr>=?')),
    plan.filter((detail) => detail.includes(index)).join('\n')
  );
  const beforeRetry = await gateway.call(neoTimelinePageReads, 'page', {
    conversationId, limit: 1, cursor: head.firstCursor!,
  });
  const old = await gateway.call(neoTimelinePageReads, 'page', {
    conversationId, limit: 2, cursor: beforeRetry.firstCursor!,
  });
  const failed = old.rows[0];
  assert(failed.kind === 'human');
  assert.equal(failed.ask.requestId, timelineId(1));
  assert.equal(failed.ask.askOrigin.messageDbId, null);
  assert.equal(failed.ask.messageStatus, 'failed');
  assert.deepEqual(failed.ask.delivery, { state: 'failed', reason: 'Front send refused', supersededBy: retryId });

  const asks = head.rows.flatMap((row) => row.kind === 'human' ? [row.ask] : []);
  assert.deepEqual(asks.map(({ messageStatus }) => messageStatus), [
    'failed', 'received', 'working', 'acknowledged', 'answered', 'queued', 'read',
  ]);
  assert.deepEqual(asks, await readNeoMessageStatuses(async (refs) => readMessageFacts(db, refs), asks));
  assert.deepEqual(asks.slice(1, 6).map(({ replyTo }) => replyTo?.excerpt), [
    'Saved todo title', 'Saved matter title', 'Saved question text', 'Original snapshot', undefined,
  ]);
  const reply = head.rows.at(-1);
  assert(reply?.kind === 'publication');
  assert.deepEqual(reply.replyPreview, { kind: 'message', author: 'user', id: timelineId(1), excerpt: 'Original words.\n\nSecond paragraph.' });
  assert.equal(reply.sourceKey, JSON.stringify([conversationId, 'ask', timelineId(1)]));

  mkdirSync(join(run, 'evidence'));
  writeFileSync(join(run, 'evidence/neo-timeline-projections.json'), JSON.stringify({
    syntheticHistoryRowsPerKind: size, statements, plan, indexBuildMs, writerLockMs, head, old,
  }, null, 2));
  console.log(`Verified ${asks.length + 1} delivery rows, 4 card excerpts, 1 external-page reply, and 2 indexed lookups across ${size} historical asks and replies.`);
  console.log(`Synthetic migration: ${indexBuildMs.toFixed(1)} ms build, ${writerLockMs.toFixed(1)} ms writer lock window.`);
} finally {
  await app.cleanup();
}
console.log('Proof exit: 0');
