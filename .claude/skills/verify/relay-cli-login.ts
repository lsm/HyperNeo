import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { seedNodeList } from '../../../packages/daemon/scripts/relay-v1-stack.ts';

const [entry, run] = process.argv.slice(-2).map((path) => resolve(path));
const repo = resolve(import.meta.dirname, '../../..');
const stack = JSON.parse(await readFile(entry, 'utf8'));
const data = join(run, 'data');
const port = 9463;
const base = `http://127.0.0.1:${port}`;
await mkdir(join(data, 'ws'), { recursive: true });
seedNodeList(stack, data);

const start = (args: string[], env: Record<string, string> = {}, capture = false) =>
  spawn(process.execPath, args, {
    cwd: repo,
    env: {
      ...process.env,
      HYPERNEO_DATA_DIR: data,
      DB_PATH: join(data, 'daemon.db'),
      HYPERNEO_RELAY_ORIGIN: stack.core_url,
      VERIFY_RELAY_STACK: entry,
      VERIFY_PORT: String(port),
      ...env,
    },
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'ignore',
  });
const cli = [
  '--preload',
  './packages/daemon/scripts/relay-v1-stack.ts',
  '--preload',
  './.claude/skills/verify/relay-cli-login-oauth.ts',
  'packages/cli/main.ts',
];
const exited = (child: ReturnType<typeof start>) =>
  new Promise((done) => (child.exitCode === null ? child.on('close', done) : done(child.exitCode)));

const exists = (name: string) =>
  access(join(data, name)).then(
    () => true,
    () => false
  );

const daemon = start(
  [...cli, '--port', String(port), '--workspace', join(data, 'ws')],
  { LOG_LEVEL: 'warn' },
  true
);
let log = '';
daemon.stdout?.on('data', (chunk) => (log += chunk));
daemon.stderr?.on('data', (chunk) => (log += chunk));
try {
  const deadline = Date.now() + 40_000;
  while (
    !(await fetch(`${base}/setup`, { method: 'HEAD' }).catch(() => undefined)) ||
    !(await exists('session-door.sock'))
  ) {
    assert(Date.now() < deadline, 'daemon did not start');
    await delay(250);
  }
  const local = (await readFile(join(data, 'local-rpc.credential'), 'utf8')).trim();
  const made = await (
    await fetch('http://localhost', {
      unix: join(data, 'session-door.sock'),
      method: 'POST',
      headers: { authorization: `Bearer ${local}` },
      body: JSON.stringify({ sender: 'cli', name: 'device.pair.create', input: { kind: 'human' } }),
    })
  ).json();
  const paired = await (
    await fetch(`${base}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: made.value.code, name: 'Proof phone' }),
    })
  ).json();
  assert(paired.credential, 'pairing failed');
  const allowed = start([
    '.claude/skills/verify/rpc.ts',
    'rpc:settings.global.update',
    JSON.stringify({ updates: { allowedHosts: ['proof.example'] } }),
  ]);
  assert.equal(await exited(allowed), 0);

  const token = await (await fetch(stack.token_url, { method: 'POST' })).text();
  const login = start([...cli, 'remote', 'login'], { VERIFY_ACCOUNT_TOKEN: token }, true);
  let output = '';
  login.stdout?.on('data', (chunk) => (output += chunk));
  login.stderr?.on('data', (chunk) => (output += chunk));
  assert.equal(await exited(login), 0, output);
  assert.match(output, /Signed in to Relay/);
  const registered = await exists('relay-endpoint.json');
  await delay(1500);

  const response = await fetch(`${base}/relay/enroll`, {
    method: 'POST',
    headers: {
      host: 'proof.example',
      'x-forwarded-proto': 'https',
      authorization: `Bearer ${paired.credential}`,
    },
    body: '{}',
  });
  const body = await response.json();
  await delay(300);
  process.stdout.write(
    `Endpoint saved by login: ${registered}. Enable relay after the token expired: status=${response.status} error=${body.error ?? 'none'}\n`
  );
  for (const line of log.split('\n').filter((line) => /relay/i.test(line)))
    process.stdout.write(`daemon log: ${line.replaceAll(token, '<token>').slice(0, 300)}\n`);
  assert(!log.includes(token) && !output.includes(token), 'the account token was printed');
  assert.equal(response.status, 200);
  assert.equal(body.relay.core_url, stack.core_url);
  assert.match(body.relay.credential_id, /^[a-f0-9]{64}$/);
} finally {
  daemon.kill('SIGTERM');
  await exited(daemon);
}
