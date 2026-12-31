import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { outputs, prepareWorkerOutputs } from '../../../packages/daemon/src/lib/work-cleanup/output-ownership.ts';
import { setOutputSessionCheck } from '../../../packages/daemon/src/lib/work-cleanup/outputs.ts';

const run = process.argv.at(-1)!;
const home = join(run, 'home');
assert.equal(process.platform, 'darwin');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_WORKER_ROOT = join(run, 'workers');

const privateProject = join(home, 'Documents', 'protected-project');
const privateRoot = join(privateProject, '.claude', 'worktrees');
mkdirSync(privateRoot, { recursive: true });
chmodSync(privateRoot, 0);
const alias = join(run, 'project-alias');
symlinkSync(privateProject, alias);
const aliasRoot = join(alias, '.claude', 'worktrees');
const ordinary = join(run, 'ordinary');
mkdirSync(ordinary);
await prepareWorkerOutputs(ordinary, 'finished');
const [build, scratch] = outputs(ordinary, 'finished');
writeFileSync(join(build, 'compiled.o'), 'rebuildable');
writeFileSync(join(scratch, 'report.md'), 'keep');
const otherWork = join(run, 'unrelated');
mkdirSync(otherWork);
await prepareWorkerOutputs(otherWork, 'separate');
const [, otherScratch] = outputs(otherWork, 'separate');
writeFileSync(join(otherScratch, 'compiled.o'), 'rebuildable');
const protectedBuilds = join(home, 'Documents', 'relocated-builds');
const builds = dirname(build);
renameSync(builds, protectedBuilds);
symlinkSync(protectedBuilds, builds);

const config = getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') });
const app = await createDaemonApp({ config: { ...config, disableGoalProcessing: true }, verbose: false });
try {
  await app.jobProcessor.stop();
  const gateway = app.db.gateway;
  const call = gateway.call.bind(gateway);
  gateway.call = async (...args) => {
    if (args[1] === 'finishedOutputs')
      return [
        { folder: ordinary, job: 'finished', owners: [] },
        { folder: otherWork, job: 'separate', owners: [] },
      ];
    if (args[1] === 'owners')
      return [privateProject, alias].map((repo, index) => ({
        ref: { adapter: 'hyperneo', id: 'fixture-' + index },
        path: repo,
        repo,
        owner: { kind: 'finished_worker' },
      }));
    return call(...args);
  };
  setOutputSessionCheck(app.db, async () => false);
  const operation = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep')!;
  const result = await operation.execute({}, { source: 'rpc', principal: 'local' });
  for (const inventory of [privateRoot, aliasRoot, privateProject, alias]) {
    assert(!result.kept.error?.includes(inventory), 'Cleanup attempted to list a private worktree root');
    assert(result.kept.outside_cleanup_scope?.includes(inventory), 'Cleanup did not report the skipped scope');
  }
  assert(
    result.outputs?.outside_cleanup_scope?.some(({ directory }) => directory === builds),
    'Cleanup did not exclude the protected build inventory'
  );
  assert(
    result.outputs?.outside_cleanup_scope?.some(({ directory }) => directory === build),
    'Cleanup did not exclude the protected build candidate'
  );
  assert(existsSync(join(build, 'compiled.o')));
  assert(!existsSync(otherScratch));
  assert(existsSync(join(scratch, 'report.md')));
  console.log('PASS: skipped private worktree and output roots, reclaimed a verified output, and retained evidence.');
} finally {
  chmodSync(privateRoot, 0o700);
  await app.cleanup();
}
