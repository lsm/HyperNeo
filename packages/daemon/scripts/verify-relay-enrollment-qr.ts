import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { lstat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createDaemonApp } from '../src/app.ts';
import { getConfig } from '../src/config.ts';
import { readLocalCredential } from '../src/lib/pairing/local-credential.ts';
import { commitRelayQrPin } from '../src/storage/repositories/relay-qr-repository.ts';
import { Database } from '../src/storage/sqlite-compat.ts';

const [entry, ...options] = process.argv.slice(2);
const run = resolve(options.pop()!);
const redeem = options.includes('--redeem');
const grants = options.includes('--grants');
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
  const dbPath = join(data, 'daemon.db');
  async function launch() {
    const daemon = await createDaemonApp({
      config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath }), disableWorktrees: true },
      standalone: true,
      verbose: false,
    });
    await daemon.jobProcessor.stop();
    return daemon;
  }
  app = await launch();
  assert.notEqual(app.server.port, 8399);
  let base = `http://127.0.0.1:${app.server.port}`;
  const credential = readLocalCredential(join(data, 'local-rpc.credential'));
  assert(credential);
  const request = (
    originHeader: string,
    headers: Record<string, string> = {},
    path = '/pair2/request'
  ) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { origin: originHeader, authorization: `Bearer ${credential}`, ...headers },
      body: '{}',
      signal,
    });
  assert.equal(
    (await request(base, {}, '/pair2/request?relayOnly=1')).status,
    404,
    'Relay-only QR stays unavailable before redemption is wired'
  );
  const local = await (await request(base)).json();
  assert(local.ticket);
  assert.equal(local.relay, undefined);
  const secure = 'https://proof.example';
  app.settingsManager.updateGlobalSettings({ allowedHosts: ['proof.example'] });
  const secureRequest = () =>
    request(secure, {
      host: 'proof.example',
      'x-forwarded-proto': 'https',
    });
  const first = await (await secureRequest()).json();
  assert(first.relay, 'A paired HTTPS request should receive relay QR fields');
  assert.equal(first.relay.version, 0);
  assert.equal(first.relay.relay_host, new URL(origin).host);
  for (const name of ['e_id', 'e_signing_key', 'e_encryption_key', 'credential_id', 'r', 'p'])
    assert.match(first.relay[name], /^[a-f0-9]{64}$/);
  assert(!JSON.stringify(first).includes(token));
  const next = await (await secureRequest()).json();
  assert.equal(next.relay.e_id, first.relay.e_id);
  for (const name of ['credential_id', 'r', 'p'])
    assert.notEqual(next.relay[name], first.relay[name]);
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
  const blocked = await door('device.pair.create', relayOnly);
  assert.equal(blocked.kind, 'completed');
  assert.equal(blocked.value.ok, false);
  assert.match(blocked.value.reason, /HTTPS Tailscale address/);
  const combined = { ...relayOnly, qr: 'combined', address: secure };
  const rpc = await promisify(execFile)(
    process.execPath,
    ['.claude/skills/verify/rpc.ts', 'device.pair.create', JSON.stringify(combined)],
    { signal, env: { ...process.env, VERIFY_PORT: String(app.server.port) } }
  );
  assert.deepEqual(JSON.parse(rpc.stdout).reply, {
    ok: false,
    reason: 'This action needs the user.',
  });
  const terminal = await door('device.pair.create', combined);
  assert.equal(terminal.kind, 'completed');
  assert(terminal.value.ok);
  assert.equal(terminal.value.relay.e_id, first.relay.e_id);
  assert.match(terminal.value.code, /^[A-Z2-9]+$/);
  assert.equal(registrations, 1, 'Settings and the local terminal share relay registration');
  await writeFile(tokenFile, 'invalid-proof-token');
  const addressOnly = await door('device.pair.create', combined);
  assert.equal(addressOnly.kind, 'completed');
  assert(addressOnly.value.ok);
  assert.equal(addressOnly.value.relay, undefined);
  assert.match(addressOnly.value.code, /^[A-Z2-9]+$/);
  await writeFile(tokenFile, token);
  assert.equal((await lstat(join(data, 'relay-endpoint.json'))).mode & 0o777, 0o600);
  if (redeem) {
    const { verifyRelayRedemption, checkActivation, createProofPhone } = await import(
      './verify-relay-redemption.ts'
    );
    const phone = await verifyRelayRedemption(String(origin), first.relay);
    const firstPin = {
      request_id: first.requestId,
      code_id: null,
      peer_id: phone.peerId,
      peer_key: phone.peerKey,
      psk: null,
    };
    try {
      await checkActivation(phone);
    } finally {
      phone.close();
    }
    await app.cleanup();
    app = await launch();
    assert.notEqual(app.server.port, 8399);
    base = `http://127.0.0.1:${app.server.port}`;
    const fromTerminal = await verifyRelayRedemption(String(origin), terminal.value.relay);
    const secondPin = {
      request_id: null,
      code_id: terminal.value.codeId,
      peer_id: fromTerminal.peerId,
      peer_key: fromTerminal.peerKey,
      psk: null,
    };
    try {
      await checkActivation(fromTerminal);
    } finally {
      fromTerminal.close();
    }
    const cancel = async (requestId: string) => {
      const response = await fetch(`${base}/pair2/cancel`, {
        method: 'POST',
        headers: { origin: base, authorization: `Bearer ${credential}` },
        body: JSON.stringify({ requestId }),
        signal,
      });
      assert.equal(response.status, 200, 'the desktop cancels the pairing ticket');
    };
    const cancelled = await verifyRelayRedemption(String(origin), next.relay, () =>
      cancel(next.requestId)
    );
    try {
      for (let attempt = 0; attempt < 6; attempt++) {
        assert(!(await cancelled.readPair()), 'the cancelled target must never activate');
        await delay(30, undefined, { signal });
      }
    } finally {
      cancelled.close();
    }
    const stale = await (await secureRequest()).json();
    const replacement = await (await secureRequest()).json();
    const returningPhone = createProofPhone();
    const peerId = returningPhone.local.toString('hex');
    const peerKey = returningPhone.encryptionKey.toString('hex');
    assert(
      await app.db.gateway.run(commitRelayQrPin, {
        host: stale.relay.relay_host,
        credential: stale.relay.credential_id,
        peerId,
        peerKey,
        signature: '00'.repeat(64),
        now: Date.now(),
      }),
      'seed a daemon pin for a peer that can register with the relay again'
    );
    const replaced = await verifyRelayRedemption(
      String(origin),
      replacement.relay,
      () => cancel(stale.requestId),
      returningPhone
    );
    try {
      await checkActivation(replaced);
    } finally {
      replaced.close();
    }
    const persisted = new Database(dbPath, { readonly: true });
    try {
      const readPin = persisted.prepare(`SELECT request_id, code_id, peer_id, peer_key, psk
        FROM relay_qr_joins WHERE credential_id = ? AND peer_id IS NOT NULL`);
      assert.deepEqual(readPin.get(first.relay.credential_id), firstPin);
      assert.deepEqual(readPin.get(terminal.value.relay.credential_id), secondPin);
      assert.equal(readPin.get(next.relay.credential_id), null);
      assert.equal(readPin.get(stale.relay.credential_id), null, 'retire the cancelled pin');
      assert.deepEqual(readPin.get(replacement.relay.credential_id), {
        request_id: replacement.requestId,
        code_id: null,
        peer_id: peerId,
        peer_key: peerKey,
        psk: null,
      });
    } finally {
      persisted.close();
    }
    process.stdout.write(
      'Verified relay activation and durable peer pins for 2 scanned invitations across a daemon restart. Cancelled during confirmation: 1. Cancelled pins: 0. Replacement pins: 1.\n'
    );
  }
  if (grants) {
    const { verifyRelayRedemption, checkActivation } = await import('./verify-relay-redemption.ts');
    const phone = await verifyRelayRedemption(String(origin), first.relay);
    try {
      await checkActivation(phone);
      const pair = (path: string, body: object) =>
        fetch(`${base}/pair2/${path}`, {
          method: 'POST',
          body: JSON.stringify(body),
          signal,
        });
      const key = generateKeyPairSync('ed25519');
      const phoneKey = key.publicKey
        .export({ type: 'spki', format: 'der' })
        .subarray(-32)
        .toString('base64url');
      const bound = await pair('bind', { ticket: first.ticket, phoneKey });
      assert.equal(bound.status, 200);
      const { bindNonce, requestId } = await bound.json();
      const signature = sign(
        null,
        Buffer.from(`${requestId}:${bindNonce}`),
        key.privateKey
      ).toString('base64url');
      const completed = await pair('complete', { requestId, phoneKey, signature });
      assert.equal(completed.status, 200);
      const persisted = new Database(dbPath, { readonly: true });
      try {
        assert.equal(
          persisted
            .prepare('SELECT 1 FROM relay_qr_joins WHERE credential_id = ?')
            .get(first.relay.credential_id),
          null,
          'a successful address grant must retire the QR and its activated relay pin'
        );
      } finally {
        persisted.close();
      }
      process.stdout.write('Address grants: 1. Remaining pins for the granted ticket: 0.\n');
    } finally {
      phone.close();
    }
  }
  if (process.env.VERIFY_BROWSER) {
    await app.cleanup();
    app = undefined;
    const { verifyRelayEnrollmentPage } = await import(
      '../../../.claude/skills/verify/relay-enrollment-qr-web.mjs'
    );
    await verifyRelayEnrollmentPage(run, credential, first.relay.e_id);
  }
  process.stdout.write(
    `Verified combined QR fields on trusted HTTPS and the local terminal, plus address pairing on plain HTTP and during a relay outage. Registrations: ${registrations}.\n`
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
