import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { lstat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createDaemonApp } from '../src/app.ts';
import { getConfig } from '../src/config.ts';
import { readLocalCredential } from '../src/lib/pairing/local-credential.ts';

const [entry, directory] = process.argv.slice(2);
const run = resolve(directory);
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
const token = randomBytes(32).toString('hex');
const accounts = join(run, 'accounts.json');
await writeFile(
  accounts,
  JSON.stringify([{ id: 'proof', token, enabled: true, maxConnections: 4 }]),
  {
    mode: 0o600,
  }
);
const relay = spawn('node', [resolve(entry), join(run, 'relay.db'), accounts], {
  env: {
    NODE_ENV: 'test',
    HOME: join(run, 'home'),
    TMPDIR: join(run, 'tmp'),
    PATH: process.env.PATH,
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const relayExit = once(relay, 'close');
const lines = createInterface({ input: relay.stdout });
const signal = AbortSignal.timeout(30_000);
const originalFetch = globalThis.fetch;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
try {
  const [origin] = await Promise.race([once(lines, 'line', { signal }), relayExit.then(() => [])]);
  assert.match(String(origin), /^http:\/\/127\.0\.0\.1:\d+$/);
  let registrations = 0;
  globalThis.fetch = new Proxy(originalFetch, {
    apply(target, receiver, args) {
      const [url] = args;
      if (url instanceof URL && url.origin === origin && url.pathname === '/v1/endpoints')
        registrations++;
      return Reflect.apply(target, receiver, args);
    },
  });
  process.env.HYPERNEO_PAIRING_V2 = 'on';
  process.env.HYPERNEO_RELAY_ORIGIN = origin;
  const tokenFile = join(run, 'relay-account-token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  process.env.HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE = tokenFile;
  app = await createDaemonApp({
    config: {
      ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(data, 'daemon.db') }),
      disableWorktrees: true,
    },
    standalone: true,
    verbose: false,
  });
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const base = `http://127.0.0.1:${app.server.port}`;
  const credential = readLocalCredential(join(data, 'local-rpc.credential'));
  assert(credential);
  const request = (originHeader: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/pair2/request`, {
      method: 'POST',
      headers: { origin: originHeader, authorization: `Bearer ${credential}`, ...headers },
      body: '{}',
      signal,
    });
  const local = await request(base);
  assert.equal(local.status, 200);
  const first = await local.json();
  assert(first.relay, 'A paired loopback request should receive relay QR fields');
  assert.equal(first.relay.version, 0);
  assert.equal(first.relay.relay_host, new URL(origin).host);
  for (const name of ['e_id', 'e_signing_key', 'e_encryption_key', 'credential_id', 'r', 'p'])
    assert.match(first.relay[name], /^[a-f0-9]{64}$/);
  assert(!JSON.stringify(first).includes(token));
  const next = await (await request(base)).json();
  assert.equal(next.relay.e_id, first.relay.e_id);
  for (const name of ['credential_id', 'r', 'p'])
    assert.notEqual(next.relay[name], first.relay[name]);
  const secure = 'https://proof.example';
  app.settingsManager.updateGlobalSettings({ allowedHosts: ['proof.example'] });
  const onHttps = await (
    await request(secure, {
      host: 'proof.example',
      'x-forwarded-proto': 'https',
    })
  ).json();
  assert.equal(onHttps.relay.e_id, first.relay.e_id);
  const insecure = await (await request('http://lan.example', { host: 'lan.example' })).json();
  assert(insecure.ticket);
  assert.equal(insecure.relay, undefined);
  const door = async (name: string, input: object) =>
    (
      await fetch('http://localhost', {
        unix: join(data, 'session-door.sock'),
        method: 'POST',
        headers: { authorization: `Bearer ${credential}` },
        body: JSON.stringify({ sender: 'cli', name, input }),
        signal,
      })
    ).json();
  const relayOnly = { kind: 'human', confirm: 'two-way', qr: 'relay-only' };
  const terminal = await door('device.pair.create', relayOnly);
  assert.equal(terminal.kind, 'completed');
  assert(terminal.value.ok);
  assert.equal(terminal.value.relay.e_id, first.relay.e_id);
  assert.match(terminal.value.code, /^[A-Z2-9]+$/);
  assert.equal(registrations, 1, 'Settings and the local terminal share relay registration');
  const beforeOutage = await door('device.pair.pending', {});
  assert.equal(beforeOutage.kind, 'completed');
  assert(beforeOutage.value.ok);
  await writeFile(tokenFile, 'invalid-proof-token');
  const unavailable = await door('device.pair.create', relayOnly);
  assert.equal(unavailable.kind, 'completed');
  assert.equal(unavailable.value.ok, false);
  assert.match(unavailable.value.reason, /relay invitation is available/);
  const afterOutage = await door('device.pair.pending', {});
  assert.deepEqual(afterOutage, beforeOutage, 'Relay failure leaves no live terminal pairing code');
  await writeFile(tokenFile, token);
  assert.equal((await lstat(join(data, 'relay-endpoint.json'))).mode & 0o777, 0o600);
  if (process.env.VERIFY_BROWSER) {
    await app.cleanup();
    app = undefined;
    const { verifyRelayEnrollmentPage } = await import(
      '../../../.claude/skills/verify/relay-enrollment-qr-web.mjs'
    );
    await verifyRelayEnrollmentPage(run, credential, first.relay.e_id);
  }
  process.stdout.write(
    `Verified relay QR fields on loopback, trusted HTTPS and the local terminal, plus plain HTTP fallback. Registrations: ${registrations}. Pending codes after unavailable relay: ${afterOutage.value.pending.length}.\n`
  );
} finally {
  globalThis.fetch = originalFetch;
  try {
    await app?.cleanup();
  } finally {
    lines.close();
    relay.kill();
    await relayExit;
  }
  process.stdout.write('Stopped the isolated daemon and relay node\n');
}
