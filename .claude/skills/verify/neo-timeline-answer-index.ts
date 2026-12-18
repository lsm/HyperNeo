import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { subscribeToStructuredLogs } from '../../../packages/daemon/src/lib/logger.ts';
import { isSqliteBusyError } from '../../../packages/daemon/src/storage/busy-retry.ts';
import { readNeoRecentAnswerRows } from '../../../packages/daemon/src/storage/repositories/neo-answered-card-read.ts';
import { NeoConversationReader } from '../../../packages/daemon/src/storage/repositories/neo-conversation-reader.ts';
import { neoTimelinePageReads } from '../../../packages/daemon/src/storage/repositories/neo-timeline-page.ts';
import { runMigrations } from '../../../packages/daemon/src/storage/schema/index.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import {
  seedTimelineHistory,
  timelineConversationId as conversationId,
} from './neo-timeline-scale-fixture.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);

const size = Number(process.argv[2]);
assert(size === 10_000 || size === 100_000);
const dbPath = join(run, 'data/daemon.db');
const index = 'idx_neo_questions_recent_answers';
const warmups = 20;
const samples = 200;
const budgetMs = 50;
const p95 = (times: number[]) =>
  times.toSorted((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];

async function startWriter() {
  const counts = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(new URL('./neo-timeline-answer-index-writer.ts', import.meta.url), {
    workerData: { dbPath, counters: counts.buffer },
  });
  let failure: unknown;
  worker.on('error', (error) => {
    failure = error;
  });
  const exit = new Promise<number>((done) => worker.once('exit', done));
  try {
    const [ready] = await Promise.race([
      once(worker, 'message'),
      exit.then((code) => {
        throw new Error(`Synthetic writer exited before startup: ${code}`);
      }),
    ]);
    assert.equal(ready, 'ready');
  } catch (error) {
    await worker.terminate();
    throw error;
  }
  return {
    get writes() {
      return Atomics.load(counts, 0);
    },
    get busyWrites() {
      return Atomics.load(counts, 1);
    },
    async close() {
      worker.postMessage('stop');
      const code = await exit;
      if (failure) throw failure;
      assert.equal(code, 0);
    },
  };
}

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath }),
    disableWorktrees: true,
    sqlQueryObservability: {
      slowThresholdMs: 0,
      summaryIntervalMs: 0,
      maxQueryGroups: 500,
      summaryQueryLimit: 1,
    },
  },
  verbose: false,
});
const statements: number[] = [];
let previewReads = 0;
const unsubscribe = subscribeToStructuredLogs(({ metadata }) => {
  if (metadata.event !== 'slow' || typeof metadata.normalizedSql !== 'string') return;
  if (metadata.normalizedSql.startsWith('with recursive current_conversation as materialized')) {
    statements.push(Number(metadata.durationMs));
  }
  if (metadata.normalizedSql.startsWith('select * from artifact_files where artifact_id = '))
    previewReads++;
});

try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  db.exec(`DROP INDEX ${index}; CREATE INDEX ${index} ON neo_questions(answered_at DESC, id DESC)
    WHERE answered_by IS NOT NULL`);
  db.run("DELETE FROM migration_markers WHERE key = 'migration_595'");
  db.transaction(() => {
    db.run('INSERT INTO neo_conversation VALUES (1, ?, 0)', conversationId);
    seedTimelineHistory(db, size);
    db.exec('CREATE TABLE synthetic_writer (n INTEGER); INSERT INTO synthetic_writer VALUES (0)');
  }, 'immediate')();
  const reader = new NeoConversationReader(db);
  const caller = { source: 'rpc', principal: 'local' } as const;
  type Input = Parameters<NeoConversationReader['readTimeline']>[0];
  const read = (input: Input) => reader.readTimeline(input, caller);
  const initial = { conversationId };
  const older = { conversationId, cursor: (await read({ conversationId, limit: 1 })).firstCursor! };
  const forward = {
    conversationId,
    direction: 'forward' as const,
    cursor: (await read({ conversationId, limit: 21 })).firstCursor!,
  };
  const inputs = { initial, older, forward };
  const root = `neo:${conversationId}`;
  const answers = readNeoRecentAnswerRows(db, root);
  assert.equal(answers.length, size === 10_000 ? 17 : 30);
  const expected = await Promise.all(Object.values(inputs).map(read));
  const baseline = await read({ conversationId, limit: 100 });
  const earlier = await read({ conversationId, cursor: baseline.firstCursor! });
  assert.deepEqual(
    [...earlier.rows, ...baseline.rows]
      .filter((row) => row.kind === 'answer')
      .map(({ stableId }) => stableId),
    answers.map(({ id }) => id).reverse()
  );

  const explain = (connection: Database, sql: string, args: (string | number | null)[]) =>
    (connection.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map(
      ({ detail }) => detail
    );

  function snapshotPlan(connection: Database) {
    let details: string[] = [];
    readNeoRecentAnswerRows(
      {
        prepare(sql: string) {
          return {
            all(root: string | null) {
              details = explain(connection, sql, [root]);
              return [];
            },
          };
        },
      } as unknown as Database,
      root
    );
    assert(details.some((line) => line.includes(index)));
    return details;
  }

  function plan(input: Input) {
    let details: string[] = [];
    const runner = new neoTimelinePageReads.Repository({
      prepare(sql: string) {
        return {
          all(...args: (string | number | null)[]) {
            details = explain(db, sql, args);
            return [];
          },
        };
      },
    } as unknown as Database);
    runner.page(input, true);
    for (const token of [
      'idx_neo_conversation_asks_chronology',
      'idx_neo_publications_chronology',
    ]) {
      assert(
        details.some((line) => line.includes(token)),
        token
      );
    }
    assert.equal(
      details.filter((line) => line.includes('idx_neo_questions_answer_scope (scope=?')).length,
      2
    );
    assert(!details.some((line) => line.includes('idx_neo_publications_replies')));
    return details;
  }

  const beforePlan = plan(initial);
  type Phase = 'before' | 'after';
  const snapshotPlans: Partial<Record<Phase, string[]>> = {};
  const snapshotSamples: Record<Phase, [number[], number[]]> = {
    before: [[], []],
    after: [[], []],
  };
  const results = [];
  let indexBuildMs = 0;
  let writerLockMs = 0;
  const lockProbe = new Database(dbPath);
  const upgrade = new Database(dbPath);
  try {
    upgrade.exec('PRAGMA busy_timeout = 1000');
    for (const phase of ['before', 'after'] as const) {
      if (phase === 'after') {
        upgrade.exec('BEGIN IMMEDIATE');
        const start = performance.now();
        try {
          runMigrations(upgrade, () => {});
          indexBuildMs = performance.now() - start;
          assert.throws(
            () => lockProbe.exec('BEGIN IMMEDIATE'),
            (error) => isSqliteBusyError(error)
          );
          upgrade.exec('COMMIT');
        } catch (error) {
          if (upgrade.inTransaction) upgrade.exec('ROLLBACK');
          throw error;
        }
        writerLockMs = performance.now() - start;
        lockProbe.exec('BEGIN IMMEDIATE');
        lockProbe.exec('ROLLBACK');
        assert.deepEqual(await Promise.all(Object.values(inputs).map(read)), expected);
      }
      const snapshot = new Database(dbPath, { readonly: true });
      try {
        const columns = snapshot.prepare(`PRAGMA index_info(${index})`).all() as { name: string }[];
        assert.deepEqual(
          columns.map(({ name }) => name),
          phase === 'before'
            ? ['answered_at', 'id']
            : ['answered_at', 'id', 'matter_id', 'session_id']
        );
        const readSnapshotAnswers = () => readNeoRecentAnswerRows(snapshot, root);
        assert.deepEqual(readSnapshotAnswers(), answers);
        snapshotPlans[phase] = snapshotPlan(snapshot);
        for (const writing of [false, true]) {
          for (const [direction, input] of Object.entries(inputs)) {
            const writer = writing ? await startWriter() : undefined;
            try {
              for (let n = 0; n < warmups; n++) {
                await read(input);
                readSnapshotAnswers();
              }
              const offset = statements.length;
              const previewOffset = previewReads;
              const elapsed: number[] = [];
              const snapshotElapsed: number[] = [];
              let expectedPreviews = 0;
              let snapshotReadsOverlappingWrites = 0;
              for (let n = 0; n < samples; n++) {
                const count = statements.length;
                const start = performance.now();
                const page = await read(input);
                JSON.stringify(page);
                elapsed.push(performance.now() - start);
                assert.equal(
                  statements.length - count,
                  1,
                  `${phase} ${direction} history SQL count`
                );
                expectedPreviews += page.rows.filter(
                  (row) => row.kind === 'human' && row.ask.previewContext
                ).length;
                const snapshotStart = performance.now();
                const writesBeforeSnapshot = writer?.writes ?? 0;
                readSnapshotAnswers();
                const writesAfterSnapshot = writer?.writes ?? 0;
                snapshotElapsed.push(performance.now() - snapshotStart);
                if (writesAfterSnapshot > writesBeforeSnapshot) snapshotReadsOverlappingWrites++;
              }
              assert(expectedPreviews > 0);
              assert.equal(previewReads - previewOffset, expectedPreviews);
              assert(!writer || writer.writes > 0);
              if (writer && size === 100_000) {
                assert(
                  snapshotReadsOverlappingWrites > 0,
                  `${phase} ${direction}: writes must overlap snapshot reads`
                );
              }
              const result = {
                phase,
                direction,
                writing,
                writes: writer?.writes ?? 0,
                busyWrites: writer?.busyWrites ?? 0,
                snapshotReadsOverlappingWrites,
                warmups,
                samples,
                historyStatements: statements.length - offset,
                previewReads: expectedPreviews,
                pageP95Ms: p95(elapsed),
                sqlP95Ms: p95(statements.slice(offset)),
                snapshotAnswersP95Ms: p95(snapshotElapsed),
              };
              snapshotSamples[phase][Number(writing)].push(...snapshotElapsed);
              results.push(result);
              console.log(JSON.stringify(result));
            } finally {
              await writer?.close();
            }
          }
        }
      } finally {
        snapshot.close();
      }
    }
  } finally {
    upgrade.close();
    lockProbe.close();
  }
  const snapshotAnswersByWriter = [false, true].map((writing) => {
    const before = snapshotSamples.before[Number(writing)];
    const after = snapshotSamples.after[Number(writing)];
    assert.equal(before.length, samples * Object.keys(inputs).length);
    assert.equal(after.length, before.length);
    const comparison = {
      writing,
      samples: before.length,
      beforeP95Ms: p95(before),
      afterP95Ms: p95(after),
    };
    console.log(JSON.stringify({ snapshotAnswerComparison: comparison }));
    return comparison;
  });
  mkdirSync(join(run, 'evidence'));
  writeFileSync(
    join(run, 'evidence/neo-timeline-answer-index.json'),
    JSON.stringify(
      {
        runner: { platform: process.platform, arch: process.arch, vcpus: availableParallelism() },
        rowsPerKind: size,
        budgetMs,
        indexBuildMs,
        writerLockMs,
        beforePlan,
        afterPlan: plan(initial),
        snapshotPlans,
        snapshotAnswersByWriter,
        results,
      },
      null,
      2
    )
  );
  assert(
    results
      .filter(({ phase }) => phase === 'after')
      .every(({ pageP95Ms }) => pageP95Ms <= budgetMs),
    `At least one ${size}-row page p95 exceeds ${budgetMs} ms after the index migration`
  );
  if (size === 100_000) {
    for (const { writing, beforeP95Ms, afterP95Ms } of snapshotAnswersByWriter) {
      assert(
        afterP95Ms <= beforeP95Ms,
        `Snapshot answer p95 regressed from ${beforeP95Ms.toFixed(2)} to ${afterP95Ms.toFixed(2)} ms (writer: ${writing})`
      );
    }
  }
} finally {
  unsubscribe();
  await app.cleanup();
}
console.log('Proof exit: 0');
