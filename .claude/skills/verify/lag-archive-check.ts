import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { startDaemonLagDiagnostics } from '../../../packages/daemon/src/lib/event-loop-lag.ts';

const run = resolve(process.argv.at(-1)!);
assert(process.env.NODE_ENV === 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')), 'fresh synthetic database required');
mkdirSync(join(run, 'home'), { recursive: true });
mkdirSync(join(run, 'data'), { recursive: true });
const logs = join(run, 'logs');
const app = await createDaemonApp({
  config: {
    ...getConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(run, 'data/daemon.db'),
      structuredLogFilePath: join(logs, 'daemon.jsonl'),
      structuredLogMaxBytes: 20_000,
      structuredLogRetainedFiles: 1,
    }),
    sqlQueryObservability: {
      slowThresholdMs: 250,
      summaryIntervalMs: 300_000,
      maxQueryGroups: 500,
      summaryQueryLimit: 10,
    },
  },
  verbose: false,
});
const stop = startDaemonLagDiagnostics(app.messageHub, (line) => console.error(line));
try {
  await new Promise((done) => setTimeout(done, 300));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1350);
  await new Promise((done) => setTimeout(done, 600));
  app.db
    .getDatabase()
    .prepare(
      'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 3000000) SELECT count(*) FROM c'
    )
    .get();
  await new Promise((done) => setTimeout(done, 600));
  for (let i = 0; i < 400; i++) console.error(`synthetic filler ${i} ${'x'.repeat(100)}`);
} finally {
  stop();
  await app.cleanup();
}

const rotated = readdirSync(logs)
  .filter((name) => name.endsWith('.jsonl'))
  .map((name) => readFileSync(join(logs, name), 'utf8'))
  .join('');
const archive = join(logs, 'lag-archive');
const files = readdirSync(archive).map((name) => join(archive, name));
const archived = files.map((path) => readFileSync(path, 'utf8')).join('');
const blocks = archived.match(/Event loop blocked for \d+ms/g) ?? [];
const slow = archived.match(/"message":"sqlite\.query\.slow"/g) ?? [];
process.stdout.write(
  `rotated log has block: ${rotated.includes('Event loop blocked')}\n` +
    `archive files: ${files.length}, blocks: ${blocks.length}, slow queries: ${slow.length}\n`
);
assert(!rotated.includes('Event loop blocked'), 'rotation should have dropped the block');
assert(blocks.length >= 1 && slow.length >= 1);
const reports = archived
  .split('\n')
  .filter((line) => line.includes('"message":"event_loop.lag_activity"'))
  .map((line) => JSON.parse(line));
process.stdout.write(`block CPU reports: ${reports.length}\n`);
assert(reports.length >= 1, 'the block CPU report should be archived');
assert(typeof reports[0].metadata.resources.threadCpuMs === 'number');
assert(typeof reports[0].machineLoad.runnable === 'number');
const tally = spawnSync('bun', [join(import.meta.dirname, '../../../scripts/daemon-lag-tally.ts'), ...files], {
  encoding: 'utf8',
});
process.stdout.write(tally.stdout);
assert.equal(tally.status, 0);
assert(/\| block \| \d+ \|/.test(tally.stdout), 'the tally should attribute the block');
assert(/\| slow query \| \d+ \|/.test(tally.stdout), 'the tally should attribute the slow query');
