import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { scheduleTurnEmbedding } from '../../../packages/daemon/src/lib/drivers/turn-embedding.ts';
import { scheduleDriverRefresh } from '../../../packages/daemon/src/lib/neo/driver-refresh.ts';
import { schedulePackSweep } from '../../../packages/daemon/src/lib/neo/pack-sweep.ts';
import { scheduleNeoNightlyReorganize } from '../../../packages/daemon/src/lib/neo/reorganize-nightly.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { scheduleUsageIngest } from '../../../packages/daemon/src/lib/usage/ingest.ts';
import { requestWorkCleanupSweep } from '../../../packages/daemon/src/lib/work-cleanup/disk-guard.ts';
import { JobQueueProcessor } from '../../../packages/daemon/src/storage/job-queue-processor.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const dir of ['workspace', 'evidence']) mkdirSync(join(run, dir), { recursive: true });

const processors: JobQueueProcessor[] = [];
const start = JobQueueProcessor.prototype.start;
const mainSql: string[] = [];
const evidence: Record<string, unknown> = { mainSql };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;

try {
  JobQueueProcessor.prototype.start = function () {
    processors.push(this);
  };
  try {
    app = await createDaemonApp({
      config: {
        ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }),
        disableWorktrees: true,
        disableGoalProcessing: true,
      },
      verbose: false,
    });
  } finally {
    JobQueueProcessor.prototype.start = start;
  }
  assert.notEqual(app.server.port, 8399);

  const repo = app.jobQueue;
  const raw = app.db.getDatabase();
  assert.equal(raw, repo.db);
  raw.prepare("DELETE FROM job_queue WHERE status = 'pending'").run();
  const fixtures = [
    ['neo.work.driver.refresh', { scope: 'neo' }],
    ['neo.pack.sweep', { scope: 'neo' }],
    ['neo.projects.reorganize.nightly', { scope: 'neo', lastRunAt: Date.now() }],
    ['work.turns.embed', { scope: 'turns' }],
    ['usage.ingest', {}],
    ['work.cleanup.sweep', {}],
    ['work.driver.health', { scope: 'local' }],
  ] as const;
  const jobs = fixtures.map(([queue, payload]) => repo.enqueue({ queue, payload }));
  const health = repo.enqueue({
    queue: 'work.driver.health',
    payload: { scope: 'local' },
    runAt: Date.now() + 2 * 86_400_000,
  });
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({
    createSocket: createLocalSocket,
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
  });
  hub.registerTransport(transport);
  await transport.initialize();

  const prepare = raw.prepare;
  raw.prepare = (...args) => {
    const sql = args[0];
    if (/FROM job_queue\s+WHERE queue = \?\s+AND status IN/.test(sql) ||
        sql.includes("UPDATE job_queue SET run_at = ? WHERE id = ? AND status = 'pending'"))
      mainSql.push(sql.trim());
    return Reflect.apply(prepare, raw, args);
  };
  try {
    await hub.request('system.health', {});
    const deadline = Date.now() + 10_000;
    while (jobs.some(({ id }) => repo.getJob(id)?.status !== 'completed') && Date.now() < deadline) {
      if (jobs.some(({ id }) => repo.getJob(id)?.status === 'pending'))
        await Promise.all(processors.map((processor) => processor.tick()));
      await new Promise((resume) => setTimeout(resume, 20));
    }
    evidence.jobs = jobs.map(({ id }) => repo.getJob(id));
    const successors = jobs.map(({ queue }) => repo.listJobs({ queue, status: 'pending' }));
    evidence.successors = successors;
    for (const { id, queue, payload } of jobs) {
      assert.equal(repo.getJob(id)?.status, 'completed', queue);
      const pending = repo.listJobs({ queue, status: 'pending' });
      assert.equal(pending.length, 1, queue);
      assert.deepEqual(pending[0].payload, payload, queue);
      assert(pending[0].runAt > Date.now(), queue);
    }
    const nextHealth = repo.getJob(health.id);
    assert(nextHealth && nextHealth.runAt < health.runAt);
    evidence.healthRescheduled = nextHealth.id === health.id;
    await Promise.all([0, 1].flatMap(() => [
      scheduleDriverRefresh(repo),
      schedulePackSweep(repo),
      scheduleNeoNightlyReorganize(repo, Date.now() + 86_400_000, null),
      scheduleTurnEmbedding(repo),
      scheduleUsageIngest(repo),
      requestWorkCleanupSweep(repo),
    ]));
    const diskJobs = repo.listJobs({ queue: 'work.cleanup.sweep', status: 'pending' });
    assert.equal(diskJobs.length, 2);
    assert.equal(diskJobs.filter(({ payload }) => payload.reason === 'disk').length, 1);
    for (const [index, { queue }] of jobs.entries()) {
      const pending = repo.listJobs({ queue, status: 'pending' })
        .filter(({ payload }) => payload.reason !== 'disk');
      assert.deepEqual(pending, successors[index], queue);
    }
    evidence.diskSuccessors = diskJobs.filter(({ payload }) => payload.reason === 'disk').length;
    await hub.request('system.health', {});
    evidence.healthRpcCalls = 2;
    assert.equal(mainSql.length, 0, 'recurring producers issued queue SQL on main');
  } finally {
    raw.prepare = prepare;
  }
} finally {
  await transport?.close();
  await Promise.all(processors.map((processor) => processor.stop()));
  await app?.cleanup();
  writeFileSync(join(run, 'evidence/recurring-queue-writer.json'), JSON.stringify(evidence, null, 2));
}
console.log('7 completed jobs, 7 recurring successors, 1 disk successor, 2 health RPCs, 0 main queue statements');
