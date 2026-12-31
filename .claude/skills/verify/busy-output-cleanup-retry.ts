import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { outputs, prepareWorkerOutputs } from '../../../packages/daemon/src/lib/work-cleanup/output-ownership.ts';
import { setOutputSessionCheck } from '../../../packages/daemon/src/lib/work-cleanup/outputs.ts';
import { withWorkerStart } from '../../../packages/daemon/src/lib/work-cleanup/output-lease.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_WORKER_ROOT = join(run, 'workers');
const checkpoint = join(run, 'data/work/sweep-progress.json');
const rows = ['first', 'after-move', 'interrupted'].map(name => ({
  folder: join(run, name), owners: [],
}));
const [first, afterMove, interrupted] = rows.map(({ folder }) => outputs(folder)[0]);
const initial = process.argv.includes('--write-checkpoint');
async function prepare(folder: string) {
  mkdirSync(folder);
  await prepareWorkerOutputs(folder);
  const [builds, scratch] = outputs(folder);
  writeFileSync(join(builds, 'compiled.o'), 'rebuildable output');
  writeFileSync(join(scratch, 'proof.txt'), 'protected evidence');
}
if (!initial) {
  const child = spawnSync(process.execPath, [import.meta.path, '--write-checkpoint', run], {
    stdio: 'inherit', timeout: 30_000,
  });
  assert.equal(child.status, 42);
  const saved = JSON.parse(readFileSync(checkpoint, 'utf8'));
  for (const directory of [first, afterMove]) {
    assert(existsSync(join(directory, 'compiled.o')));
    assert(!saved.completed.includes(directory), 'A busy output was marked completed.');
    assert(!saved.deferred.includes(directory), 'A busy output was classified as interrupted.');
    assert(saved.outputs.some((item: {directory: string; reason: string}) =>
      item.directory === directory && item.reason === 'removal_busy'));
  }
  assert(saved.deferred.includes(interrupted));
}

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  if (initial) {
    for (const { folder } of rows) await prepare(folder);
  }
  const gateway = app.db.gateway;
  const call = gateway.call.bind(gateway);
  gateway.call = async (...args) => args[1] === 'finishedOutputs' ? rows : call(...args);
  const releaseStart = Promise.withResolvers<void>();
  const start = initial ? withWorkerStart(() => releaseStart.promise) : undefined;
  setOutputSessionCheck(app.db, async (candidate) => {
    if (initial && candidate === interrupted) {
      releaseStart.resolve();
      await start;
      process.exit(42);
    }
    return false;
  });
  const operation = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep')!;
  const sweep = () => operation.execute({}, { source: 'rpc', principal: 'local' });
  const resumed = await sweep();
  assert(!initial);
  for (const directory of [first, afterMove]) {
    assert(!existsSync(directory));
    assert(resumed.outputs.removed.some((row: {directory: string}) => row.directory === directory));
  }
  assert(existsSync(interrupted));
  await sweep();
  assert(!existsSync(interrupted));
  for (const { folder } of rows) assert(existsSync(join(outputs(folder)[1], 'proof.txt')));
  console.log('PASS: retried two busy output roots after restart, reclaimed the interrupted sibling in a later sweep, and preserved three evidence files.');
} finally {
  await app.cleanup();
}
