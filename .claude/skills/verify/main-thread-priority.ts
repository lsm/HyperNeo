import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.platform, 'darwin', 'Thread priorities are read with the macOS ps');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace', 'evidence', 'bin'])
  mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const { spawnInWorker, spawnProcess } = await import(
  '../../../packages/daemon/src/lib/runtime-spawn/index.ts'
);
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const threads = () => {
  const { stdout } = Bun.spawnSync(['/bin/ps', '-M', '-p', String(process.pid)]);
  return stdout.toString().match(/\b\d+[TFR]\b/g) ?? [];
};
const mainThread = () => Number.parseInt(threads()[0], 10);
const started = async (spawn: typeof spawnProcess) => {
  const child = spawn(['/bin/sh', '-c', 'ps -o pri= -p $$'], { stdout: 'pipe' });
  return Number((await new Response(child.stdout as ReadableStream).text()).trim());
};

const before = mainThread();
const app = await createDaemonApp({
  config: getConfig({
    host: '127.0.0.1',
    port: 0,
    dbPath: join(run, 'data/daemon.db'),
    workspaceRoot: join(run, 'workspace'),
  }),
  verbose: false,
});
try {
  assert.notEqual(app.server.port, 8399);
  const evidence = {
    before,
    mainThread: mainThread(),
    fixedThreads: threads().filter((priority) => !priority.endsWith('T')),
    startedDirectly: await started(spawnProcess),
    startedFromWorker: await started(spawnInWorker),
  };
  console.log(JSON.stringify(evidence));
  writeFileSync(join(run, 'evidence/main-thread-priority.json'), JSON.stringify(evidence, null, 2));
  assert.ok(evidence.mainThread > before, `The main thread stayed at ${evidence.mainThread}`);
  assert.deepEqual(
    evidence.fixedThreads,
    [`${evidence.mainThread}R`],
    'Only the main thread must keep a fixed priority'
  );
  assert.equal(evidence.startedDirectly, before);
  assert.equal(evidence.startedFromWorker, before);
} finally {
  await app.cleanup();
}
process.exit(0);
