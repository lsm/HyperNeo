import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readMessageFacts } from '../../../packages/daemon/src/lib/neo/message-status.ts';
import { NeoConversationAskRepository } from '../../../packages/daemon/src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoPublicationRepository } from '../../../packages/daemon/src/storage/repositories/neo-publication-repository.ts';
import { runMigrations } from '../../../packages/daemon/src/storage/schema/index.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'data'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);

const dbPath = join(run, 'data/daemon.db');
const conversationId = '10000000-0000-4000-8000-000000000001';
const size = 100_000;
const fixture = new Database(dbPath);
try {
  fixture.exec('PRAGMA journal_mode = WAL');
  runMigrations(fixture, () => {});
  fixture.exec(`
    DROP TRIGGER neo_asks_reply_state_insert;
    DROP TRIGGER neo_publications_reply_state_insert;
    DROP TRIGGER neo_publications_reply_state_update;
    DROP TRIGGER neo_publications_reply_state_delete;
    ALTER TABLE neo_conversation_asks DROP COLUMN reply_status;
    ALTER TABLE neo_conversation_asks DROP COLUMN reply_publication_id;
    DELETE FROM migration_markers WHERE key = 'migration_594';
    CREATE TRIGGER interrupt_reply_backfill BEFORE UPDATE ON neo_conversation_asks
    WHEN OLD.request_id = 'ask-501' BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;
  `);
  fixture.transaction(() => {
    fixture.run('INSERT INTO neo_conversation VALUES (1, ?, 0)', conversationId);
    const rows =
      'WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < ?2)';
    fixture.run(
      `${rows} INSERT INTO neo_conversation_asks (conversation_id, request_id, payload_json, created_at)
      SELECT ?1, 'ask-' || n, '{}', '2000-01-01T00:00:00.000Z' FROM numbers`,
      conversationId,
      size
    );
    fixture.run(
      `${rows} INSERT INTO neo_publications (conversation_id, publication_id, payload_json, created_at)
      SELECT ?1, 'reply-' || n, json_object('replyTo', json_array('ask-' || n)), '2000-01-01T00:00:00.000Z'
      FROM numbers`,
      conversationId,
      size
    );
  }, 'immediate')();
  assert.throws(() => runMigrations(fixture, () => {}), /synthetic interruption/);
  assert.deepEqual(
    fixture
      .query('SELECT count(*) AS count FROM neo_conversation_asks WHERE reply_status IS NOT NULL')
      .get(),
    { count: 500 }
  );
  assert(
    fixture
      .query("SELECT 1 FROM migration_markers WHERE key = 'migration_594_reply_sequence:500'")
      .get()
  );
  assert.equal(
    fixture.query("SELECT 1 FROM migration_markers WHERE key = 'migration_594'").get(),
    null
  );
  fixture.exec(`
    DROP TRIGGER interrupt_reply_backfill;
    CREATE TRIGGER reject_replayed_reply BEFORE UPDATE OF reply_status ON neo_conversation_asks
    WHEN OLD.reply_status IS NOT NULL BEGIN SELECT RAISE(ABORT, 'backfill rewrote a committed reply'); END;
  `);
} finally {
  fixture.close();
}

const start = performance.now();
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath }), disableWorktrees: true },
  verbose: false,
});
const restartMs = performance.now() - start;
try {
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  db.exec('DROP TRIGGER reject_replayed_reply');
  assert(db.query("SELECT 1 FROM migration_markers WHERE key = 'migration_594'").get());
  assert.deepEqual(
    db
      .query(`
    SELECT count(*) AS count FROM neo_conversation_asks
    WHERE reply_status = 'answered' AND reply_publication_id = 'reply-' || substr(request_id, 5)
  `)
      .get(),
    { count: size }
  );
  const asks = new NeoConversationAskRepository(db);
  const publications = new NeoPublicationRepository(db);
  const late = crypto.randomUUID();
  const other = crypto.randomUUID();
  const origin = (messageId: string) => ({ sessionId: `neo:${conversationId}`, messageId });
  const addAsk = (requestId: string) =>
    assert(
      asks.append({
        conversationId,
        requestId,
        content: 'Synthetic ask',
        askOrigin: origin(requestId),
      }).accepted
    );
  const publish = (replyTo: string[], workOn = false) => {
    const publicationId = crypto.randomUUID();
    const result = publications.append({
      conversationId,
      publicationId,
      replyTo,
      workOn,
      verbatim: true,
      fullText: 'Synthetic reply',
      links: [],
    });
    assert(result.accepted, JSON.stringify(result));
    return publicationId;
  };
  const stored = db.prepare(
    'SELECT reply_status, reply_publication_id FROM neo_conversation_asks WHERE conversation_id = ? AND request_id = ?'
  );
  let parityChecks = 0;
  const check = (id: string, status: string | null, publication: string | null) => {
    assert.deepEqual(stored.get(conversationId, id), {
      reply_status: status,
      reply_publication_id: publication,
    });
    assert.equal(
      readMessageFacts(db, [{ conversationId, requestId: id, askOrigin: origin(id) }])[0]
        ?.replyStatus,
      status ?? undefined
    );
    parityChecks++;
  };
  const first = publish([late]);
  assert.equal(stored.get(conversationId, late), null);
  addAsk(late);
  addAsk(other);
  check(late, 'answered', first);
  const ack = publish([late], true);
  check(late, 'answered', first);
  const newer = publish([late, other]);
  check(late, 'answered', newer);
  check(other, 'answered', newer);
  const change =
    db.prepare(`UPDATE neo_publications SET payload_json = json_set(payload_json, '$.replyTo', json_array(?))
    WHERE conversation_id = ? AND publication_id = ?`);
  change.run(other, conversationId, newer);
  check(late, 'answered', first);
  db.run(
    `UPDATE neo_publications SET payload_json = json_set(payload_json, '$.workOn', json('false'))
    WHERE conversation_id = ? AND publication_id = ?`,
    conversationId,
    ack
  );
  check(late, 'answered', ack);
  db.run(
    `UPDATE neo_publications SET payload_json = json_set(payload_json, '$.workOn', json('true'))
    WHERE conversation_id = ? AND publication_id = ?`,
    conversationId,
    ack
  );
  check(late, 'answered', first);
  const remove = db.prepare(
    'DELETE FROM neo_publications WHERE conversation_id = ? AND publication_id = ?'
  );
  assert.throws(
    () =>
      db.transaction(() => {
        remove.run(conversationId, first);
        assert.deepEqual(stored.get(conversationId, late), {
          reply_status: 'acknowledged',
          reply_publication_id: ack,
        });
        throw new Error('synthetic rollback');
      }, 'immediate')(),
    /synthetic rollback/
  );
  check(late, 'answered', first);
  remove.run(conversationId, first);
  check(late, 'acknowledged', ack);
  remove.run(conversationId, ack);
  check(late, null, null);
  check(other, 'answered', newer);
  const evidence = {
    committedBeforeRestart: 500,
    totalBackfilled: size,
    restartMs,
    parityChecks,
  };
  mkdirSync(join(run, 'evidence'));
  writeFileSync(
    join(run, 'evidence/neo-timeline-ask-reply-state.json'),
    JSON.stringify(evidence, null, 2)
  );
  console.log(JSON.stringify(evidence));
} finally {
  await app.cleanup();
}
console.log('Proof exit: 0');
