import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { outputs, prepareWorkerOutputs } from '../../../packages/daemon/src/lib/work-cleanup/output-ownership.ts';
import { setOutputSessionCheck } from '../../../packages/daemon/src/lib/work-cleanup/outputs.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!process.env.HYPERNEO_WORKER_ROOT);
const checkpoint = join(run, 'data/work/sweep-progress.json');
const log = join(run, 'data/sweep.jsonl');
const rows = ['missing', 'first', 'second', 'slow', 'last'].map(name => ({
  folder: join(run, name), owners: [],
}));
const roots = rows.map(({ folder }) => outputs(folder)[0]);
const object = (i: number) => join(roots[i], 'compiled.o');
const attempt = Number(process.argv.at(-2));
if (!attempt) {
  for (const i of [1, 2]) {
    const child = spawnSync(process.execPath, [import.meta.path, String(i), run], {
      stdio: 'inherit', timeout: 30000,
    });
    assert.equal(child.status, 42);
    assert(existsSync(checkpoint), 'missing checkpoint on entry to present root');
    const saved = JSON.parse(readFileSync(checkpoint, 'utf8'));
    assert(saved.completed.includes(roots[0]));
    assert(!saved.completed.includes(roots[i]));
    assert.deepEqual(saved.deferred, roots.slice(1, i + 1));
    if (i === 2) assert(saved.completed.includes(outputs(rows[1].folder)[1]));
  }
}
const app = await createDaemonApp({ config: { ...getConfig({
  host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'),
  structuredLogFilePath: log, workspaceRoot: join(run, 'home'),
}), disableGoalProcessing: true }, verbose: false });
try {
  await app.jobProcessor.stop();
  if (attempt === 1) {
    for (const i of [1, 2, 3, 4]) {
      await prepareWorkerOutputs(rows[i].folder);
      writeFileSync(object(i), 'object');
      writeFileSync(join(outputs(rows[i].folder)[1], 'proof.txt'), 'keep');
    }
  }
  const gateway = app.db.gateway;
  const call = gateway.call.bind(gateway);
  gateway.call = async (...args) => args[1] === 'finishedOutputs' ? rows : call(...args);
  let checks = 0;
  setOutputSessionCheck(app.db, async (path, _, original) => {
    checks++;
    if (attempt) {
      assert.equal(path, roots[attempt]);
      process.exit(42);
    }
    if (original === roots[3]) return new Promise<boolean>(() => {});
    return false;
  });
  const sweep = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep')!;
  const manual = () => sweep.execute({}, { source: 'rpc', principal: 'local' });
  const guard = setTimeout(() => process.exit(43), 30000);
  const digest = await manual();
  clearTimeout(guard);
  assert.equal(digest.outputs.session_timeout.length, 1);
  assert.equal(digest.outputs.interrupted.length, 2);
  assert.equal(checks, 4);
  assert(!existsSync(checkpoint));
  for (const i of [1, 2, 3]) assert(existsSync(object(i)));
  assert(!existsSync(object(4)));
  setOutputSessionCheck(app.db, async () => false);
  await manual();
  for (const i of [1, 2, 3, 4]) {
    assert(!existsSync(object(i)));
    assert(existsSync(join(outputs(rows[i].folder)[1], 'proof.txt')));
  }
} finally {
  await app.cleanup();
}
const events = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  .filter(event => event.message === 'work.cleanup.output').map(event => event.metadata);
for (const operation of ['inventory', 'candidate_scan', 'open_files', 'sessions', 'checkpoint']) {
  for (const phase of ['enter', 'exit'])
    assert(events.some(row => row.operation === operation && row.phase === phase &&
      row.claim && row.root && !row.root.includes('/') && row.elapsedMs >= 0), operation);
}
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'evidence/events.json'), JSON.stringify(events));
console.log({ restarts: 2, timedOut: 1, retried: 3, protected: 4, events: events.length });
