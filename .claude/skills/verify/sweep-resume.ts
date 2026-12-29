import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { requestWorkCleanupSweep } from '../../../packages/daemon/src/lib/work-cleanup/disk-guard.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const queue = 'work.cleanup.sweep';
const app = await createDaemonApp({ config: { ...getConfig({ host: '127.0.0.1', port: 0,
  dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'home') }), disableGoalProcessing: true }, verbose: false });
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  for (let i = 0; i < 33; i++)
    mkdirSync(join(run, 'data/work/evidence', String(i)), { recursive: true });
  const gateway = app.db.gateway;
  const call = gateway.call.bind(gateway);
  let inventories = 0;
  let folders = 0;
  gateway.call = async (...args) => {
    if (args[1] === 'finishedOutputs' && !args[2] && !args[3]) inventories++;
    if (args[1] === 'evidence') folders++;
    return call(...args);
  };
  const scheduled = app.jobQueue.enqueue({ queue, payload: {}, runAt: Date.now() });
  const disk = await requestWorkCleanupSweep(app.jobQueue);
  assert(disk);
  await app.jobProcessor.tick();
  await app.jobProcessor.stop();
  const statuses = [scheduled, disk].map(({ id }) => app.jobQueue.getJob(id)?.status);
  const counts = { inventories, folders, statuses };
  console.log(counts);
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/counts.json'), JSON.stringify(counts));
  assert.deepEqual(statuses, ['completed', 'completed']);
  assert.equal(inventories, 1);
  assert.equal(folders, 33);
} finally {
  await app.cleanup();
}
