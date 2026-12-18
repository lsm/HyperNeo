import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { handleLongHorizonAgentReminderFire } from '../../../packages/daemon/src/lib/job-handlers/long-horizon-agent-reminder-fire.handler.ts';
import { JobQueueRepository } from '../../../packages/daemon/src/storage/repositories/job-queue-repository.ts';
import { SpaceAgentReminderRepository } from '../../../packages/daemon/src/storage/repositories/space-agent-reminder-repository.ts';
import { SpaceAgentRepository } from '../../../packages/daemon/src/storage/repositories/space-agent-repository.ts';
import { SpaceRepository } from '../../../packages/daemon/src/storage/repositories/space-repository.ts';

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
      `INSERT INTO spaces (id, slug, workspace_path, name, status, created_at, updated_at)
       VALUES ('space-1', 'space-1', '/synthetic/1', 'Space 1', 'active', 1, 1)`
    )
    .run();
  raw
    .prepare(
      `INSERT INTO space_long_horizon_agents (id, space_id, handle, display_name, created_at, updated_at)
       VALUES ('agent-1', 'space-1', 'agent', 'Agent', 1, 1)`
    )
    .run();
  raw
    .prepare(
      `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
       INSERT INTO space_long_horizon_agent_reminders
         (id, space_id, agent_id, title, trigger_type, run_at, next_run_at, created_at, updated_at)
       SELECT 'reminder-'||i, 'space-1', 'agent-1', 'Reminder '||i, 'at',
         4102444800000+i, 4102444800000+i, i, i FROM n`
    )
    .run();
  const prepare = raw.prepare;
  let mainReads = 0;
  raw.prepare = function (sql, options) {
    if (/FROM space_long_horizon_agent_reminders r\b/i.test(sql)) mainReads++;
    return prepare.call(this, sql, options);
  };
  try {
    const start = performance.now();
    const result = await handleLongHorizonAgentReminderFire(
      { id: 'proof', queue: 'proof', payload: {} } as never,
      {
        reminderRepo: new SpaceAgentReminderRepository(raw, new SpaceAgentRepository(raw)),
        spaceRepo: new SpaceRepository(raw),
        jobQueue: new JobQueueRepository(raw),
        deliver: async () => ({ delivered: true }),
      }
    );
    const elapsedMs = performance.now() - start;
    assert.equal(result.scanned, 0);
    console.log(JSON.stringify({ scanned: result.scanned, elapsedMs, mainReads }));
    assert.equal(mainReads, 0);
  } finally {
    raw.prepare = prepare;
  }
} finally {
  await app.cleanup();
}
