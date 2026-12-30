import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { outputs, prepareWorkerOutputs } from '../../../packages/daemon/src/lib/work-cleanup/output-ownership.ts';
import { setOutputSessionCheck } from '../../../packages/daemon/src/lib/work-cleanup/outputs.ts';
import { hasSessionReference } from '../../../packages/daemon/src/lib/work-cleanup/session-paths.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_WORKER_ROOT = join(run, 'workers');
const checkpoint = join(run, 'data/work/sweep-progress.json');
const restricted = join(run, 'unrelated', 'protected');
const session = join(restricted, 'session');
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
  mkdirSync(session, { recursive: true });
  chmodSync(restricted, 0);
  const child = spawnSync(process.execPath, [import.meta.path, '--write-checkpoint', run], {
    stdio: 'inherit', timeout: 30_000,
  });
  chmodSync(restricted, 0o700);
  assert.equal(child.status, 42);
  const saved = JSON.parse(readFileSync(checkpoint, 'utf8'));
  for (const directory of [first, afterMove]) {
    assert(existsSync(join(directory, 'compiled.o')));
    assert(!saved.completed.includes(directory), 'A permission failure was marked completed.');
    assert(!saved.deferred.includes(directory), 'A handled failure was classified as interrupted.');
    assert(saved.outputs.some((item: {directory: string; reason: string}) =>
      item.directory === directory && item.reason === 'session_permission_denied'));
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
    for (const { folder } of rows.slice(1)) await prepare(folder);
  }
  const gateway = app.db.gateway;
  const call = gateway.call.bind(gateway);
  gateway.call = async (...args) => {
    if (args[1] === 'finishedOutputs') return rows;
    if (args[1] === 'owners' && initial && !existsSync(first)) await prepare(rows[0].folder);
    return call(...args);
  };
  setOutputSessionCheck(app.db, async (candidate, _workspace, original) => {
    if (initial && candidate === interrupted) process.exit(42);
    const denied = initial && (candidate === first || original === afterMove);
    return hasSessionReference(candidate, new Set(denied ? [session] : []),
      undefined, original ? [original] : undefined);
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
  console.log('PASS: retried two handled permission failures after restart, reclaimed the interrupted sibling in a later sweep, and preserved three evidence files.');
} finally {
  await app.cleanup();
}
