import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = process.argv[2];
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(!existsSync(data));
const db = join(data, 'daemon.db');
mkdirSync(data);
mkdirSync(join(run, 'workspace'));
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
writeFileSync(`${db}.lock`, String(process.pid));
utimesSync(`${db}.lock`, 0, 0);

const child = spawn(
  process.execPath,
  [fileURLToPath(new URL('../../../packages/daemon/main.ts', import.meta.url))],
  {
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
  }
);
let log = '';
let closed = false;
const exited = new Promise((resolve) =>
  child.once('close', (code, signal) => {
    closed = true;
    resolve({ code, signal });
  })
);
child.stdout.on('data', (chunk) => { log += chunk.toString(); });
child.stderr.on('data', (chunk) => { log += chunk.toString(); });
child.on('error', (error) => { log += String(error); });
const terminate = () => child.kill('SIGKILL');
process.once('SIGINT', terminate);
process.once('SIGTERM', terminate);
try {
  const deadline = Date.now() + 30_000;
  while (!/\bPort:\s*[1-9]\d*/.test(log) && !closed && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.match(log, /\bPort:\s*[1-9]\d*/, 'Daemon must listen despite the stale lock');
  assert(!closed, 'Daemon must stay running');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, { code: 0, signal: null });
  console.log('1 stale PID startup observed; shutdown exit 0');
} finally {
  if (!closed) terminate();
  console.log('Daemon exit', await exited);
  writeFileSync(join(run, 'evidence/daemon.log'), log);
  process.removeListener('SIGINT', terminate);
  process.removeListener('SIGTERM', terminate);
}
