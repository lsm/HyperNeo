import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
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
const rows = ['slow', 'sibling'].map(name => ({ folder: join(run, name), owners: [] }));
const [slow, sibling] = rows.map(({ folder }) => outputs(folder)[0]);
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
const spawn = Bun.spawn;
const reap = Promise.withResolvers<void>();
let visibleExit: Promise<number> | undefined;
let actualExit: Promise<number> | undefined;
let holdNextLookup = false;
try {
  await app.jobProcessor.stop();
  for (const { folder } of rows) {
    mkdirSync(folder);
    await prepareWorkerOutputs(folder);
    const [builds, scratch] = outputs(folder);
    writeFileSync(join(builds, 'compiled.o'), 'rebuildable output');
    writeFileSync(join(scratch, 'proof.txt'), 'protected evidence');
  }
  const gateway = app.db.gateway;
  const call = gateway.call.bind(gateway);
  gateway.call = async (...args) => args[1] === 'finishedOutputs' ? rows : call(...args);
  Bun.spawn = new Proxy(spawn, {
    apply(target, receiver, args) {
      if (!holdNextLookup || !Array.isArray(args[0]) || args[0].at(-2) !== '-e' || args[1]?.env?.BUN_BE_BUN !== '1')
        return Reflect.apply(target, receiver, args);
      holdNextLookup = false;
      const child = Reflect.apply(target, receiver, [
        [...args[0].slice(0, -1), 'await new Response(process.stdin).text(); await Bun.sleep(60_000);'],
        args[1],
      ]);
      actualExit = child.exited;
      visibleExit = Promise.all([child.exited, reap.promise]).then(([exitCode]) => exitCode);
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        exitCode: null,
        exited: visibleExit,
        kill: child.kill.bind(child),
      };
    },
  });
  let delaySlow = true;
  setOutputSessionCheck(app.db, async (candidate, _workspace, original) => {
    if (candidate === slow && delaySlow) {
      delaySlow = false;
      holdNextLookup = true;
    }
    return hasSessionReference(candidate, new Set(), undefined, original ? [original] : undefined);
  });
  const operation = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep')!;
  const sweep = () => operation.execute({}, { source: 'rpc', principal: 'local' });
  const first = await sweep();
  assert(actualExit && visibleExit, 'The delayed subprocess did not run.');
  assert.notEqual(await actualExit, 0, 'The expired lookup was not killed.');
  assert(existsSync(join(slow, 'compiled.o')));
  assert(!existsSync(sibling), 'The pending subprocess stopped an unrelated cleanup.');
  assert(first.outputs.session_timeout.some((row: {directory: string}) => row.directory === slow));
  await assert.rejects(hasSessionReference(slow, new Set()), /still exiting/);
  reap.resolve();
  await visibleExit;
  const second = await sweep();
  assert(second.outputs.removed.some((row: {directory: string}) => row.directory === slow));
  assert(!existsSync(slow));
  for (const { folder } of rows) assert(existsSync(join(outputs(folder)[1], 'proof.txt')));
  console.log('PASS: reclaimed the unrelated output while the timed-out lookup was still exiting, then retried the held output and kept both evidence files.');
} finally {
  reap.resolve();
  Bun.spawn = spawn;
  await app.cleanup();
}
