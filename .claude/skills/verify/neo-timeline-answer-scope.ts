import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { gatewayFor } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { readNeoRecentAnswerRows } from '../../../packages/daemon/src/storage/repositories/neo-answered-card-read.ts';
import { neoTimelinePageReads } from '../../../packages/daemon/src/storage/repositories/neo-timeline-page.ts';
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
const root = `neo:${conversationId}`;
const foreign = 'neo:10000000-0000-4000-8000-000000000002';
const size = 100_000;
let backfilledBeforeRestart: number;
const fixture = new Database(dbPath);
try {
  fixture.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL');
  runMigrations(fixture, () => {});
  fixture.exec(`
    DROP TRIGGER neo_questions_scope_insert;
    DROP TRIGGER neo_questions_scope_reassign;
    DROP TRIGGER neo_matters_answer_scope_reassign;
    DROP INDEX idx_neo_questions_answer_scope;
    ALTER TABLE neo_questions DROP COLUMN scope;
    DELETE FROM migration_markers WHERE key = 'migration_593';
    CREATE TRIGGER interrupt_scope_backfill BEFORE UPDATE ON neo_questions
    WHEN OLD.id = 'q-000501' BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;
  `);
  fixture.transaction(() => {
    fixture.run('INSERT INTO neo_conversation VALUES (1, ?, 0)', conversationId);
    fixture.run(
      `INSERT INTO neo_matters (id, parent_id, session_id, title, request, created_at, updated_at)
       VALUES ('parent', NULL, ?1, '', '', 0, 0), ('child', 'parent', ?2, '', '', 0, 0)`,
      root,
      foreign
    );
    fixture.run(
      `WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < ?3)
       INSERT INTO neo_questions (id, matter_id, session_id, text, kind, created_at, answered_by, answered_at)
       SELECT printf('q-%06d', n), CASE WHEN n = 1 THEN 'child' END,
         CASE WHEN n = 1 THEN NULL WHEN n < 20 THEN ?1 WHEN n < 32 THEN 'worker' ELSE ?2 END,
         'Synthetic answer', 'reply', 0, 'chat', CASE WHEN n < 32 THEN 1 ELSE n END
       FROM numbers`,
      root,
      foreign,
      size
    );
  }, 'immediate')();
  assert.throws(() => runMigrations(fixture, () => {}), /synthetic interruption/);
  backfilledBeforeRestart = (
    fixture.query('SELECT count(*) AS count FROM neo_questions WHERE scope IS NOT NULL').get() as {
      count: number;
    }
  ).count;
  assert.equal(backfilledBeforeRestart, 500);
  assert.equal(
    fixture.query("SELECT 1 FROM migration_markers WHERE key = 'migration_593'").get(),
    null
  );
  fixture.exec(`
    DROP TRIGGER interrupt_scope_backfill;
    CREATE TRIGGER reject_replayed_scope BEFORE UPDATE OF scope ON neo_questions
    WHEN OLD.scope IS NOT NULL BEGIN SELECT RAISE(ABORT, 'backfill rewrote a committed scope'); END;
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
  const complete = db.query('SELECT count(*) AS count FROM neo_questions WHERE scope IS NOT NULL');
  assert.deepEqual(complete.get(), { count: size });
  assert(db.query("SELECT 1 FROM migration_markers WHERE key = 'migration_593'").get());
  db.exec('DROP TRIGGER reject_replayed_scope');
  const sql = `SELECT id FROM (
    SELECT * FROM (SELECT id, answered_at FROM neo_questions WHERE scope = ? AND answered_by IS NOT NULL
      AND answered_at IS NOT NULL ORDER BY answered_at DESC, id DESC LIMIT 30)
    UNION ALL
    SELECT * FROM (SELECT id, answered_at FROM neo_questions WHERE scope = 'shared' AND answered_by IS NOT NULL
      AND answered_at IS NOT NULL ORDER BY answered_at DESC, id DESC LIMIT 30)
  ) ORDER BY answered_at DESC, id DESC LIMIT 30`;
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(root) as { detail: string }[];
  assert.equal(
    plan.filter(({ detail }) => detail.includes('idx_neo_questions_answer_scope') && detail.includes('scope=?')).length,
    2
  );
  const check = async () => {
    const expected = readNeoRecentAnswerRows(db, root).map(({ id }) => id);
    assert.deepEqual((db.prepare(sql).all(root) as { id: string }[]).map(({ id }) => id), expected);
    const page = await gatewayFor(db).call(neoTimelinePageReads, 'page', {
      conversationId,
      limit: 100,
    });
    assert.deepEqual(
      page.rows.filter(({ kind }) => kind === 'answer').map(({ stableId }) => stableId),
      expected.toReversed()
    );
    return expected.length;
  };
  const answerCounts = [await check()];
  db.run(`UPDATE neo_matters SET session_id = ? WHERE id = 'parent'`, foreign);
  db.run(`UPDATE neo_questions SET session_id = ? WHERE id = 'q-000002'`, foreign);
  answerCounts.push(await check());
  db.run(`UPDATE neo_matters SET parent_id = NULL, session_id = ? WHERE id = 'child'`, root);
  db.run(
    `INSERT INTO neo_questions (id, session_id, text, kind, created_at)
     VALUES ('new', ?, '', 'reply', 0)`,
    root
  );
  db.run("UPDATE neo_questions SET answered_by = 'button', answered_at = 2 WHERE id = 'new'");
  answerCounts.push(await check());
  assert.deepEqual(answerCounts, [30, 29, 30]);
  mkdirSync(join(run, 'evidence'));
  const evidence = { backfilledBeforeRestart, totalBackfilled: size, restartMs, answerCounts, plan };
  writeFileSync(join(run, 'evidence/neo-timeline-answer-scope.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  await app.cleanup();
}
console.log('Proof exit: 0');
