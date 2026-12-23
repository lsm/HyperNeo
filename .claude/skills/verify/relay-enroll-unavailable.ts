import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const run = process.argv.at(-1)!;
const repo = resolve(import.meta.dirname, '../../..');

async function enroll(
  label: string,
  port: number,
  expected: string,
  { origin, account }: { origin?: string; account?: object } = {}
) {
  const data = join(run, label);
  await mkdir(join(data, 'ws'), { recursive: true });
  if (account)
    await writeFile(join(data, 'relay-account.json'), JSON.stringify(account), { mode: 0o600 });
  const child = spawn(
    process.execPath,
    ['run', 'packages/cli/main.ts', '--port', String(port), '--workspace', join(data, 'ws')],
    {
      cwd: repo,
      env: {
        ...process.env,
        HYPERNEO_DATA_DIR: data,
        DB_PATH: join(data, 'daemon.db'),
        ...(origin === undefined ? {} : { HYPERNEO_RELAY_ORIGIN: origin }),
      },
      stdio: 'ignore',
    }
  );
  try {
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 40_000;
    while (!(await fetch(`${base}/setup`, { method: 'HEAD' }).catch(() => undefined))) {
      assert(Date.now() < deadline, 'daemon did not start');
      await delay(250);
    }
    const local = (await readFile(join(data, 'local-rpc.credential'), 'utf8')).trim();
    const door = async (name: string, input: object) =>
      (
        await fetch('http://localhost', {
          unix: join(data, 'session-door.sock'),
          method: 'POST',
          headers: { authorization: `Bearer ${local}` },
          body: JSON.stringify({ sender: 'cli', name, input }),
        })
      ).json();
    const made = await door('device.pair.create', { kind: 'human' });
    assert(made.value?.code, `no pairing code: ${JSON.stringify(made)}`);
    const paired = await (
      await fetch(`${base}/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: made.value.code, name: 'Proof phone' }),
      })
    ).json();
    assert(paired.credential, `pairing failed: ${JSON.stringify(Object.keys(paired))}`);
    const allowed = spawn(
      process.execPath,
      [
        '.claude/skills/verify/rpc.ts',
        'rpc:settings.global.update',
        JSON.stringify({ updates: { allowedHosts: ['proof.example'] } }),
      ],
      {
        cwd: repo,
        env: { ...process.env, HYPERNEO_DATA_DIR: data, VERIFY_PORT: String(port) },
        stdio: 'ignore',
      }
    );
    assert.equal(await new Promise((done) => allowed.on('exit', done)), 0);
    const response = await fetch(`${base}/relay/enroll`, {
      method: 'POST',
      headers: {
        host: 'proof.example',
        'x-forwarded-proto': 'https',
        'content-type': 'application/json',
        authorization: `Bearer ${paired.credential}`,
      },
      body: '{}',
    });
    const body = await response.json();
    const isDeviceId = body.error === paired.deviceId;
    process.stdout.write(
      `${label}: status=${response.status} error=${isDeviceId ? '<paired device id>' : body.error}\n`
    );
    return response.status === 503 && body.error === expected;
  } finally {
    child.kill('SIGTERM');
    await new Promise((done) => (child.exitCode === null ? child.on('exit', done) : done(null)));
  }
}

const account = { origin: 'https://relay.hyperneo.dev', accessToken: 'expired-proof', expiresAt: 0 };
const results = await Promise.all([
  enroll('relay-disabled', 9461, 'relay_unavailable', { origin: 'off' }),
  enroll('relay-not-signed-in', 9462, 'relay_sign_in_required'),
  enroll('relay-login-expired', 9463, 'relay_sign_in_required', { account }),
]);
assert.deepEqual(results, [true, true, true]);
