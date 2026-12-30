import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spyOn } from 'bun:test';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoService } from '../../../packages/daemon/src/lib/neo/service.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const work = join(run, 'data/work');
const candidate = join(work, 'evidence/finished');
mkdirSync(candidate, { recursive: true });
writeFileSync(join(candidate, 'fixture.txt'), 'generated fixture');
const checkpoint = join(work, 'sweep-progress.json');
const torn = '{"digest":{"removed":[';
const invalid = '{"digest":{"removed":[],"kept":{}},"outputs":{"wrong":true}}';
writeFileSync(checkpoint, torn);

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
    if (args[1] === 'evidence' && args[2] === 'finished')
      return { todo: { state: 'done', since: Date.now() - 8 * 86_400_000 }, goneAt: null };
    return call(...args);
  };
  const operation = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep')!;
  const result = await operation.execute({}, { source: 'rpc', principal: 'local' });
  assert(!existsSync(candidate), JSON.stringify(result));
  mkdirSync(candidate);
  writeFileSync(checkpoint, invalid);
  const second = await operation.execute({}, { source: 'rpc', principal: 'local' });
  assert(!existsSync(candidate), JSON.stringify(second));
  const retained = readdirSync(work)
    .filter((name) => name.startsWith('sweep-progress.json.invalid-'))
    .map((name) => readFileSync(join(work, name), 'utf8'));
  assert.deepEqual(retained.sort(), [torn, invalid].sort());
  console.log(JSON.stringify({ invalidCheckpointsKept: 2, directoriesRemoved: 2 }));
} finally {
  await app.cleanup();
  backgroundSweep.mockRestore();
}
