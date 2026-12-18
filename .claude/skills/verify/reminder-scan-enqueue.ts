import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { enqueueLongHorizonAgentReminderScanIfMissing } from '../../../packages/daemon/src/lib/job-handlers/long-horizon-agent-reminder-fire.handler.ts';
import { JobQueueRepository } from '../../../packages/daemon/src/storage/repositories/job-queue-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  const raw = app.db.getDatabase();
  raw
    .prepare(
      `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<200000)
       INSERT INTO job_queue
         (id, queue, status, payload, priority, max_retries, retry_count, run_at, created_at)
       SELECT 'synthetic-'||i, 'synthetic.queue.'||(i%50), 'completed', '{}', 0, 3, 0, i, i FROM n`
    )
    .run();
  const prepare = raw.prepare;
  let mainStatements = 0;
  raw.prepare = function (sql, options) {
    if (/\bjob_queue\b/i.test(sql)) mainStatements++;
    return prepare.call(this, sql, options);
  };
  try {
    const jobQueue = new JobQueueRepository(raw);
    const start = performance.now();
    for (let i = 0; i < 20; i++) {
      await enqueueLongHorizonAgentReminderScanIfMissing(jobQueue, 4102444800000);
    }
    const elapsedMs = performance.now() - start;
    const pending = prepare
      .call(
        raw,
        `SELECT COUNT(*) AS n FROM job_queue WHERE queue = 'longHorizonAgentReminder.fire' AND status = 'pending'`
      )
      .get() as { n: number };
    console.log(JSON.stringify({ elapsedMs, mainStatements, pendingScans: pending.n }));
    assert.equal(pending.n, 1);
    assert.equal(mainStatements, 0);
  } finally {
    raw.prepare = prepare;
  }
} finally {
  await app.cleanup();
}
