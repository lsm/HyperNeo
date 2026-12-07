import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = process.argv.at(-1)!;
const legacySource = process.argv.length > 3 ? resolve(process.argv[2]) : undefined;
const data = join(run, 'data');
assert.equal(process.platform, 'darwin', 'The legacy lock recovery proof requires macOS');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(!existsSync(data));

const db = join(data, 'daemon.db');
const pidFile = `${db}.lock`;
const evidence = join(run, 'evidence');
mkdirSync(data);
mkdirSync(join(run, 'workspace'));
mkdirSync(evidence);
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
writeFileSync(pidFile, '1');
utimesSync(pidFile, 0, 0);

const main = fileURLToPath(new URL('../../../packages/daemon/main.ts', import.meta.url));
const preload = join(run, 'legacy-lock.ts');
const steppedClock = join(run, 'stepped-clock.ts');
const reusedPid = join(run, 'reused-pid.ts');
writeFileSync(
  steppedClock,
  `
    const realNow = Date.now;
    Date.now = () => realNow() + (365 * 24 * 60 * 60 * 1_000);
  `
);
writeFileSync(
  reusedPid,
  `import { writeFileSync } from 'node:fs';
   writeFileSync(process.env.DB_PATH + '.lock', String(process.pid));\n`
);
if (legacySource) {
  writeFileSync(
    preload,
    `Bun.plugin({
       name: 'verify-legacy-database-lock',
       setup(build) {
         build.onLoad({ filter: /[/\\\\]database-lock\\.ts$/ }, () => ({
           contents: ${JSON.stringify(readFileSync(legacySource, 'utf8'))},
           loader: 'ts',
         }));
       },
     });\n`
  );
}

const children = new Set<ChildProcess>();
const terminate = () => {
  for (const child of children) child.kill('SIGKILL');
};
process.once('SIGINT', terminate);
process.once('SIGTERM', terminate);

const preloads = { legacy: preload, 'stepped-clock': steppedClock, 'reused-pid': reusedPid };
function start(label: string, mode?: keyof typeof preloads) {
  const preloaded = mode && preloads[mode];
  const child = spawn(process.execPath, preloaded ? ['--preload', preloaded, main] : [main], {
    env: {
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      HYPERNEO_PORT: '0',
      DB_PATH: db,
      HYPERNEO_DATA_DIR: data,
      HYPERNEO_WORKSPACE_PATH: join(run, 'workspace'),
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  children.add(child);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
    child.once('close', (code, signal) => {
      children.delete(child);
      writeFileSync(join(evidence, `${label}.log`), log);
      console.log(label, { code, signal });
      done({ code, signal });
    })
  );
  child.stdout.on('data', (chunk) => {
    log += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    log += chunk.toString();
  });
  child.on('error', (error) => {
    log += String(error);
  });
  const deadline = Date.now() + 30_000;
  return {
    pid: child.pid,
    async ready() {
      while (children.has(child) && Date.now() < deadline) {
        const port = Number(/\bPort:\s*(\d+)/.exec(log)?.[1]);
        if (port > 0 && port !== 8399) {
          await new Promise<void>((done, reject) => {
            const socket = connect(port, '127.0.0.1');
            socket.once('connect', () => {
              socket.destroy();
              done();
            });
            socket.once('error', reject);
            socket.setTimeout(5_000, () => socket.destroy(new Error('Listener timeout')));
          });
          return;
        }
        await new Promise((done) => setTimeout(done, 25));
      }
      assert.fail(`${label} did not listen\n${log}`);
    },
    async refused(message = /Another HyperNeo daemon is already running/) {
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      try {
        assert.deepEqual(await exited, { code: 1, signal: null });
        assert.match(log, message);
        assert.doesNotMatch(log, /\bPort:\s*[1-9]\d*/);
      } finally {
        clearTimeout(timer);
      }
    },
    async stop(signal: 'SIGTERM' | 'SIGKILL') {
      child.kill(signal);
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      try {
        assert.deepEqual(
          await exited,
          signal === 'SIGTERM' ? { code: 0, signal: null } : { code: null, signal: 'SIGKILL' }
        );
      } finally {
        clearTimeout(timer);
      }
    },
    exited,
  };
}

const owned: ReturnType<typeof start>[] = [];
function daemon(label: string, mode?: keyof typeof preloads) {
  const daemon = start(label, mode);
  owned.push(daemon);
  return daemon;
}
try {
  const current = daemon('stale-pid-recovered');
  await current.ready();
  if (legacySource) await daemon('legacy-refused-while-current-holds', 'legacy').refused();

  const marker = readFileSync(pidFile, 'utf8');
  rmSync(pidFile);
  await daemon('current-refused-without-pid-file').refused();
  writeFileSync(pidFile, marker);
  await current.stop('SIGKILL');
  assert(existsSync(pidFile), 'Expected the killed daemon to leave its compatibility record');
  assert(!existsSync(`${pidFile}.takeover`));
  assert.match(marker, /^\d+\n.+/);
  writeFileSync(pidFile, marker.replace(/^\d+/, String(process.pid)));

  const restarted = daemon('restart-after-sigkill');
  await restarted.ready();
  await restarted.stop('SIGTERM');
  assert(!existsSync(pidFile));

  const reused = daemon('starter-pid-reclaimed', 'reused-pid');
  await reused.ready();
  await reused.stop('SIGTERM');

  writeFileSync(pidFile, '');
  await daemon('current-boot-empty-lock-preserved').refused(/Cannot verify an empty legacy lock/);
  assert.equal(readFileSync(pidFile, 'utf8'), '');
  utimesSync(pidFile, 0, 0);
  const emptyRecovered = daemon('previous-boot-empty-lock-recovered');
  await emptyRecovered.ready();
  await emptyRecovered.stop('SIGTERM');

  const alias = join(data, 'alias.db');
  linkSync(db, alias);
  await daemon('hard-linked-database-refused').refused(/multiple hard links/);
  rmSync(alias);

  if (legacySource) {
    const legacy = daemon('legacy-started-after-current-stopped', 'legacy');
    await legacy.ready();
    assert.equal(readFileSync(pidFile, 'utf8'), String(legacy.pid));
    await daemon('current-refused-while-legacy-holds').refused();
    await daemon('current-refused-after-clock-step', 'stepped-clock').refused();
    await legacy.stop('SIGTERM');
    const upgraded = daemon('current-started-after-legacy-stopped');
    await upgraded.ready();
    await upgraded.stop('SIGKILL');
    const downgraded = daemon('legacy-started-after-current-sigkill', 'legacy');
    await downgraded.ready();
    await downgraded.stop('SIGTERM');
  }
  console.log(`Verified ${legacySource ? 12 : 7} startup outcomes`);
} finally {
  terminate();
  await Promise.all(owned.map((daemon) => daemon.exited));
  process.removeListener('SIGINT', terminate);
  process.removeListener('SIGTERM', terminate);
}
