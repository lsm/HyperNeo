import assert from 'node:assert/strict';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';

const run = process.argv.at(-1)!;
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
const config = getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db'), workspaceRoot: join(run, 'home') });
const app = await createDaemonApp({ config: { ...config, disableGoalProcessing: true }, verbose: false });
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const root = join(data, 'work/evidence');
  for (let i = 0; i < 6; i++) await mkdir(join(root, String(i)), { recursive: true });
  const gateway = app.db.gateway;
  const call = gateway.call.bind(gateway);
  let slow = '';
  let reads = 0;
  let saved = 0;
  const progress = join(data, 'work/sweep-progress.json');
  gateway.call = async (...args) => {
    if (args[1] === 'evidence') {
      if (++reads === 1) {
        slow = join(root, String(args[2]));
        return new Promise<never>(() => {});
      }
      if (reads === 5) saved = JSON.parse(await readFile(progress, 'utf8')).digest.kept.unknown.length;
    }
    return call(...args);
  };
  const operation = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep')!;
  const sweep = () => operation.execute({}, { source: 'rpc', principal: 'local' });
  let last = performance.now();
  let gap = 0;
  const tick = setInterval(() => {
    gap = Math.max(gap, performance.now() - last);
    last = performance.now();
  }, 25);
  const watchdog = setTimeout(() => { console.error({ reads, saved, gap }); process.exit(1); }, 16000);
  try {
    const result = await sweep() as { kept: Record<string, string[]> };
    assert.deepEqual(result.kept.timeout, [slow]);
    assert.equal(result.kept.unknown.length, 5);
    assert.equal(saved, 3);
    assert((await stat(slow)).isDirectory());
    const retry = await sweep() as typeof result;
    assert.equal(retry.kept.unknown.length, 6);
    assert(gap < 1000);
    console.log({ reads, saved, gap, retried: retry.kept.unknown.length });
  } finally {
    clearTimeout(watchdog);
    clearInterval(tick);
  }
} finally {
  await app.cleanup();
}
