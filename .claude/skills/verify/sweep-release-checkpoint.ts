import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { spyOn } from 'bun:test';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoService } from '../../../packages/daemon/src/lib/neo/service.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const checkpoint = join(run, 'data/work/sweep-progress.json');
const evidence = join(run, 'data/work/evidence');
const beforeCrash = join(evidence, 'before-crash');
const sibling = join(evidence, 'sibling');
const interrupt = process.argv.at(-2) === 'interrupt';

if (!interrupt) {
  mkdirSync(beforeCrash, { recursive: true });
  writeFileSync(join(beforeCrash, 'fixture.txt'), 'must survive an interrupted release');
  const child = spawnSync(process.execPath, ['--no-env-file', import.meta.path, 'interrupt', run], {
    stdio: 'inherit',
    timeout: 30_000,
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 73, 'the release must write an intent before touching the folder');
  assert(existsSync(join(beforeCrash, 'fixture.txt')));
  mkdirSync(sibling);
}

// Keep host disk-pressure jobs from consuming the interrupted fixture before the manual sweep.
const backgroundSweep = spyOn(NeoService.prototype, 'sweepPacks').mockResolvedValue(undefined);
const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  const gateway = app.db.gateway;
  const call = gateway.call.bind(gateway);
  gateway.call = async (...args) => {
    if (args[1] === 'evidence' && ['before-crash', 'sibling'].includes(String(args[2])))
      return { todo: { state: 'done', since: Date.now() - 8 * 86_400_000 }, goneAt: null };
    return call(...args);
  };
  if (interrupt) {
    const rm = fs.rm;
    spyOn(fs, 'rm').mockImplementation(async (path, options) => {
      if (path === beforeCrash) {
        const progress = JSON.parse(readFileSync(checkpoint, 'utf8'));
        process.exit(progress.releaseInProgress === beforeCrash ? 73 : 74);
      }
      return rm(path, options);
    });
  }
  const operation = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep')!;
  const sweep = () => operation.execute({}, { source: 'rpc', principal: 'local' });
  const resumed = (await sweep()) as { kept: Record<string, string[]> };
  assert(!interrupt, 'the child must have exited at the physical release boundary');
  assert.deepEqual(resumed.kept.interrupted_release, [beforeCrash]);
  assert(existsSync(join(beforeCrash, 'fixture.txt')));
  assert(!existsSync(sibling));
  assert(!existsSync(checkpoint));

  const write = fs.writeFile;
  const spy = spyOn(fs, 'writeFile').mockImplementation(async (path, ...args) => {
    if (String(path).startsWith(checkpoint + '.'))
      throw Object.assign(new Error('synthetic full disk'), { code: 'ENOSPC' });
    return write(path, ...args);
  });
  try {
    const full = (await sweep()) as { kept: Record<string, string[]> };
    assert.deepEqual(full.kept.release_checkpoint_unavailable, [beforeCrash]);
    assert(existsSync(join(beforeCrash, 'fixture.txt')));
  } finally {
    spy.mockRestore();
  }
  await sweep();
  assert(!existsSync(beforeCrash));
  console.log(JSON.stringify({ siblingRemoved: 1, interruptedRetried: 1, keptOnFullDisk: 1 }));
} finally {
  await app.cleanup();
  backgroundSweep.mockRestore();
}
