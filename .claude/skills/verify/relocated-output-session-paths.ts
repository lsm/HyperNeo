import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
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
assert.notEqual(process.platform, 'win32');
process.env.HYPERNEO_WORKER_ROOT = join(run, 'workers');

const unrelated = join(run, 'outside', 'unrelated');
const lookupTrace = join(run, 'unrelated-lookup-methods');
writeFileSync(lookupTrace, '');
const earlier = join(run, 'outside', 'original-checkout');
const relocated = join(run, 'outside', 'relocated-checkout');
for (const path of [unrelated, earlier, relocated]) mkdirSync(path, { recursive: true });
const historicalAlias = join(run, 'historical-alias');
const currentAlias = join(run, 'current-alias');
symlinkSync(earlier, historicalAlias);
symlinkSync(relocated, currentAlias);

const folder = join(run, 'completed-worker');
mkdirSync(folder);
const job = 'completed-job';
await prepareWorkerOutputs(folder, job);
const [builds, scratch] = outputs(folder, job);
writeFileSync(join(builds, 'compiled.o'), 'rebuildable output');
writeFileSync(join(scratch, 'proof.txt'), 'protected evidence');

const app = await createDaemonApp({
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
    disableGoalProcessing: true },
  verbose: false,
});
const spawn = Bun.spawn;
try {
  await app.jobProcessor.stop();
  const call = app.db.gateway.call.bind(app.db.gateway);
  app.db.gateway.call = async (...args) => args[1] === 'finishedOutputs' ? [{ folder, job, owners: [] }] : call(...args);
  Bun.spawn = new Proxy(spawn, {
    apply(target, receiver, args) {
      if (!Array.isArray(args[0]) || args[0].at(-2) !== '-e' || args[1]?.env?.BUN_BE_BUN !== '1')
        return Reflect.apply(target, receiver, args);
      const binding = "const fs = require('node:fs/promises');";
      assert(args[0].at(-1).includes(binding));
      const instrumented = args[0].at(-1).replace(binding, `${binding}
        const record = (method, path) => {
          if (path === ${JSON.stringify(unrelated)}) {
            require('node:fs').appendFileSync(${JSON.stringify(lookupTrace)}, method + '\\n');
            return true;
          }
          return false;
        };
        for (const method of ['stat', 'lstat', 'readlink', 'realpath']) {
          const native = fs[method];
          fs[method] = async (path, ...rest) => {
            if (record(method, path) && method === 'realpath') await Bun.sleep(60_000);
            return native(path, ...rest);
          };
        }`);
      return Reflect.apply(target, receiver, [[...args[0].slice(0, -1), instrumented], args[1]]);
    },
  });
  assert(await hasSessionReference(relocated, new Set([historicalAlias]), undefined, [earlier]));
  assert(await hasSessionReference(relocated, new Set([currentAlias]), undefined, [earlier]));
  setOutputSessionCheck(app.db, (candidate, workspace, original) =>
    hasSessionReference(candidate, new Set([unrelated]), workspace, original ? [original] : undefined));
  const sweep = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep')!;
  const result = await sweep.execute({}, { source: 'rpc', principal: 'local' });
  assert(!existsSync(builds), 'The second session check timed out and retained the verified output.');
  assert(result.outputs.removed.some((row: { directory: string }) => row.directory === builds));
  assert(existsSync(join(scratch, 'proof.txt')));
  assert(existsSync(unrelated));
  const lookups = readFileSync(lookupTrace, 'utf8').trim().split('\n');
  assert(!lookups.includes('realpath'));
  assert(lookups.filter((method) => method === (process.platform === 'darwin' ? 'lstat' : 'stat')).length >= 2, JSON.stringify(lookups));
  console.log('PASS: checked the unrelated path before and after moving the output without the slow realpath lookup, reclaimed the output, and kept evidence and both alias matches.');
} finally {
  Bun.spawn = spawn;
  await app.cleanup();
}
