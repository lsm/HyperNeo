import { spyOn } from 'bun:test';
import * as fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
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
const interrupt = process.argv.at(-2) === 'interrupt';
if (!interrupt) execFileSync(process.execPath, [import.meta.path, 'interrupt', run], { stdio: 'inherit' });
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
  let maxReadMs = 0;
  const paths = new Set<string>();
  gateway.call = async (...args) => {
    if (args[1] === 'finishedOutputs' && !args[2] && !args[3]) inventories++;
    if (args[1] === 'evidence') {
      folders++;
      paths.add(String(args[2]));
    }
    const start = performance.now();
    const result = await call(...args);
    if (args[0].name === 'work.cleanup.reads')
      maxReadMs = Math.max(maxReadMs, performance.now() - start);
    return result;
  };
  const checkpoint = join(run, 'data/work/sweep-progress.json');
  const operation = app.sessionManager.getOperationRegistry().get(queue)!;
  const manual = () => operation.execute({}, { source: 'rpc', principal: 'local' });
  if (interrupt) {
    const rename = fs.rename;
    const spy = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      if (to === checkpoint && folders === 4) throw new Error('synthetic interruption');
    });
    try {
      await assert.rejects(async () => manual(), /synthetic interruption/);
      assert.equal(inventories, 1);
      assert.equal(folders, 4);
    } finally {
      spy.mockRestore();
    }
  } else {
    const scheduled = app.jobQueue.enqueue({ queue, payload: {}, runAt: Date.now() });
    const disk = await requestWorkCleanupSweep(app.jobQueue);
    assert(disk);
    await app.jobProcessor.tick();
    const reply = await manual() as { kept: Record<string, string[]> };
    await app.jobProcessor.stop();
    assert.equal(Object.values(reply.kept).flat().length, 33);
    assert.equal(await fs.stat(checkpoint).then(() => true, () => false), false);
    const statuses = [scheduled, disk].map(({ id }) => app.jobQueue.getJob(id)?.status);
    const counts = { inventories, folders, statuses, previouslyCompleted: 4, maxReadMs };
    assert.equal(paths.size, 29);
    assert(maxReadMs < 250);
    console.log(counts);
    mkdirSync(join(run, 'evidence'), { recursive: true });
    writeFileSync(join(run, 'evidence/counts.json'), JSON.stringify(counts));
    assert.deepEqual(statuses, ['completed', 'completed']);
    assert.equal(inventories, 0);
    assert.equal(folders, 29);
  }
} finally {
  await app.cleanup();
}
