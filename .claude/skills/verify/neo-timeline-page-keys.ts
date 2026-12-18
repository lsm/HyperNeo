import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { gatewayFor } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { NeoMatterRepository } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
import { neoTimelinePageReads } from '../../../packages/daemon/src/storage/repositories/neo-timeline-page.ts';
import type { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  const conversationId = '10000000-0000-4000-8000-000000000001';
  const root = `neo:${conversationId}`;
  const foreign = 'neo:10000000-0000-4000-8000-000000000002';
  const tie = Date.parse('2030-01-01T00:00:00.019Z');
  const size = 100_000;
  const numbers = `WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < ${size})`;
  db.transaction(() => {
    db.run('INSERT INTO neo_conversation VALUES (1, ?, 0)', conversationId);
    for (const table of ['neo_conversation_asks', 'neo_publications']) {
      const idColumn = table === 'neo_conversation_asks' ? 'request_id' : 'publication_id';
      const payload =
        table === 'neo_conversation_asks'
          ? `json_object('conversationId', ?1, 'requestId', id, 'content', 'Synthetic ask',
              'askOrigin', json_object('sessionId', 'neo:' || ?1, 'messageId', id))`
          : `json_object('conversationId', ?1, 'publicationId', id, 'fullText', 'Synthetic reply', 'shortText', 'Synthetic reply')`;
      db.run(
        `${numbers} INSERT INTO ${table} (sequence, conversation_id, ${idColumn}, payload_json, created_at)
        SELECT n, ?1, id, ${payload}, CASE WHEN n > ${size - 3} THEN ?2 ELSE ?3 END
        FROM (SELECT n, printf('10000000-0000-4000-8000-%012d', n) AS id FROM numbers)`,
        conversationId,
        new Date(tie).toISOString(),
        new Date(tie - 1).toISOString()
      );
    }
    db.run(
      `${numbers} INSERT INTO neo_questions (id, session_id, text, kind, created_at, answered_by, answered_at)
      SELECT printf('q-%06d', n), CASE WHEN n = 2 THEN 'worker' WHEN n <= 31 THEN ? ELSE ? END,
        'Synthetic answer', 'reply',
        0, 'chat', CASE WHEN n <= 31 THEN ? ELSE ? + n END FROM numbers`,
      root,
      foreign,
      tie,
      tie
    );
    db.run(
      `INSERT INTO neo_matters (id, session_id, title, request, created_at, updated_at)
      VALUES ('local-parent', ?, '', '', 0, 0), ('foreign-parent', ?, '', '', 0, 0)`,
      root,
      foreign
    );
    db.run(
      `INSERT INTO neo_matters (id, session_id, parent_id, title, request, created_at, updated_at)
      VALUES ('local-child', ?, 'local-parent', '', '', 0, 0), ('foreign-child', ?, 'foreign-parent', '', '', 0, 0)`,
      foreign,
      root
    );
    const setMatter = `UPDATE neo_questions SET session_id = NULL, matter_id = ? WHERE id = ?`;
    db.run(setMatter, 'local-child', 'q-000031');
    db.run(setMatter, 'foreign-child', `q-${size}`);
    db.exec(`
      INSERT INTO neo_todos (id, matter_id, position, title, done_when, created_at, updated_at)
      VALUES ('chosen-todo', 'local-child', 0, 'Saved todo title', '', 0, 0);
      UPDATE neo_questions SET kind = 'start', todos = '["chosen-todo","missing"]',
        answer = '["chosen-todo","missing"]' WHERE id = 'q-000031';
    `);
  }, 'immediate')();

  const gateway = gatewayFor(db);
  const plans: Record<string, string[]> = {};
  const read = async (
    input: Parameters<InstanceType<typeof neoTimelinePageReads.Repository>['page']>[0],
    label?: string
  ) => {
    let statements = 0;
    const capture = {
      prepare(sql: string) {
        return {
          all(...args: (string | number)[]) {
            statements++;
            if (label) {
              const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as {
                detail: string;
              }[];
              plans[label] = plan.map(({ detail }) => detail);
              for (const index of [
                'idx_neo_conversation_asks_chronology',
                'idx_neo_publications_chronology',
              ]) {
                assert(
                  plans[label].some((detail) => detail.includes(index)),
                  `${label}: ${index}`
                );
              }
              assert.equal(
                plans[label].filter((detail) => detail.includes('idx_neo_questions_answer_scope (scope=?')).length,
                2
              );
            }
            return db.prepare(sql).all(...args);
          },
        };
      },
    } as unknown as Database;
    const page = await gateway.call(neoTimelinePageReads, 'page', input);
    assert.deepEqual(page, new neoTimelinePageReads.Repository(capture).page(input));
    assert.equal(statements, 1);
    return page;
  };
  const head = await read({ conversationId }, 'initial');
  const older = await read({ conversationId, cursor: head.firstCursor! }, 'older');
  const forward = await read(
    { conversationId, cursor: older.lastCursor!, direction: 'forward' },
    'forward'
  );
  assert.deepEqual(forward.rows, head.rows);
  const keys = [...older.rows, ...head.rows];
  const cards = keys.flatMap((row) => row.kind === 'answer' ? [row.answer] : []);
  const expected = new NeoMatterRepository(db)
    .snapshot(undefined, 20, false, undefined, [], { id: conversationId, readAnswers: true })
    .answeredCards;
  assert.deepEqual(cards, expected);
  assert.deepEqual(cards.at(-1)?.picked, [{ value: 'Saved todo title' }, { value: '' }]);
  const ids = cards.map(({ questionId }) => questionId);
  assert.deepEqual(
    ids,
    Array.from({ length: 30 }, (_, n) => `q-${String(n + 2).padStart(6, '0')}`)
  );
  assert.deepEqual(
    keys
      .filter(({ timeMs, kind }) => timeMs === tie && kind !== 'answer')
      .map(({ kind, stableId }) => [kind, stableId]),
    [
      ['human', size - 2],
      ['human', size - 1],
      ['human', size],
      ['publication', size - 2],
      ['publication', size - 1],
      ['publication', size],
    ]
  );
  mkdirSync(join(run, 'evidence'));
  writeFileSync(
    join(run, 'evidence/neo-timeline-page-keys.json'),
    JSON.stringify({ rowsPerKind: size, ids, plans, head, older, forward }, null, 2)
  );
  console.log(
    `Verified ${cards.length} answer previews, ${keys.length} keys and ${Object.keys(plans).length} indexed plans across ${size} rows per kind.`
  );
} finally {
  await app.cleanup();
}
console.log('Proof exit: 0');
