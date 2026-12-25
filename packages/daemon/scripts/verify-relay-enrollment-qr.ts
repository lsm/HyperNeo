import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { lstat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { RelayCoreClient } from 'hyperneo-relay';
import { WebSocket as ClientSocket } from 'ws';
import { createDaemonApp } from '../src/app.ts';
import { getConfig } from '../src/config.ts';
import { readLocalCredential } from '../src/lib/pairing/local-credential.ts';
import { pairConfirmCode } from '../src/lib/pairing/pair-confirm-code.ts';
import { createPairRoute } from '../src/lib/pairing/pair-route.ts';
import { createPairWaits } from '../src/lib/pairing/pair-waits.ts';
import { createPair2Route } from '../src/lib/pairing/pair2-route.ts';
import { createPairingLimiter } from '../src/lib/pairing/pairing-limiter.ts';
import { createUpgradeAuthenticator } from '../src/lib/pairing/upgrade-auth.ts';
import { DevicePairingRepository } from '../src/storage/repositories/device-pairing-repository.ts';
import { Database } from '../src/storage/sqlite-compat.ts';
import { seedNodeList, useRelayStack } from './relay-v1-stack.ts';

const [entry, ...options] = process.argv.slice(2);
const run = resolve(options.pop()!);
const redeem = options.includes('--redeem');
const grants = options.includes('--grants');
const confirmation = options.includes('--confirmation');
const push = options.includes('--push');
const httpsAddresses = options.includes('--https-addresses');
const media = options.includes('--media');
const tunnel = push || media || httpsAddresses || options.includes('--tunnel');
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
const { stack, counts } = useRelayStack(resolve(entry), run);
seedNodeList(stack, data);
const signal = AbortSignal.timeout(55_000);
setTimeout(() => {
  process.stderr.write('Relay proof timed out\n');
  process.exit(1);
}, 60_000);
const origin = stack.core_url;
const token = await (await fetch(stack.token_url, { method: 'POST', signal })).text();
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let holdRevoke: ((peerId: string) => void) | undefined;
const revokeAtCore = RelayCoreClient.prototype.revoke;
RelayCoreClient.prototype.revoke = function (endpointId) {
  if (!holdRevoke) return revokeAtCore.call(this, endpointId);
  holdRevoke(Buffer.from(endpointId).toString('hex'));
  return () => Promise.reject(new Error('core_unreachable'));
};
try {
  process.env.HYPERNEO_PAIRING_V2 = 'on';
  process.env.HYPERNEO_RELAY_ORIGIN = origin;
  const tokenFile = join(run, 'relay-account-token');
  await writeFile(tokenFile, 'invalid-proof-token', { mode: 0o600 });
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
  const loopbackQr = () => request(base, {}, '/pair2/request?relayOnly=1');
  const untrustedQr = await request(
    'http://lan.example',
    { host: 'lan.example' },
    '/pair2/request?relayOnly=1'
  );
  assert.equal(untrustedQr.status, 404);
  const local = await (await request(base)).json();
  assert(local.ticket);
  assert.equal(local.relay, undefined);
  const secure = 'https://proof.example';
  app.settingsManager.updateGlobalSettings({ allowedHosts: ['proof.example'] });
  globalThis.fetch = new Proxy(globalThis.fetch, {
    apply(target, receiver, [url, init]: [URL, RequestInit | undefined]) {
      const local = url instanceof URL && url.origin === secure ? new URL(url.pathname, base) : url;
      return Reflect.apply(target, receiver, [local, init]);
    },
  });
  const secureRequest = () =>
    request(secure, {
      host: 'proof.example',
      'x-forwarded-proto': 'https',
    });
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
  const combined = { ...relayOnly, qr: 'combined', address: secure };
  assert.equal((await loopbackQr()).status, 404);
  const blocked = await door('device.pair.create', relayOnly);
  assert.equal(blocked.kind, 'completed');
  assert.equal(blocked.value.ok, false);
  assert.match(blocked.value.reason, /No relay or HTTPS/);
  const addressOnly = await door('device.pair.create', combined);
  assert.equal(addressOnly.kind, 'completed');
  assert(addressOnly.value.ok);
  assert.equal(addressOnly.value.relay, undefined);
  await writeFile(tokenFile, token);
  counts.registrations = 0;
  const first = await (await secureRequest()).json();
  await writeFile(tokenFile, 'invalid-proof-token');
  assert(first.relay, 'A paired HTTPS request should receive relay QR fields');
  assert.equal(first.relay.version, 1);
  assert.equal(first.relay.core_url, origin);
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
  assert.equal(counts.registrations, 1, 'Settings and the local terminal share relay registration');
  assert.equal((await lstat(join(data, 'relay-endpoint.json'))).mode & 0o777, 0o600);
  if (options.includes('--device')) {
    const { verifyRelayDevice } = await import('./verify-relay-device.ts');
    await verifyRelayDevice({
      stack,
      base: () => base,
      dbPath,
      run,
      ticket: first.ticket,
      door,
      async restart() {
        await app?.cleanup();
        app = await launch();
        base = `http://127.0.0.1:${app.server.port}`;
      },
    });
  }
  if (tunnel) {
    const { verifyRelayPhone } = await import('./verify-relay-phone.ts');
    await verifyRelayPhone({
      stack,
      ticket: first,
      loopbackQr,
      addressQr: () => request(base),
      door,
      app,
      run,
      base,
      httpsAddresses,
      push,
      media,
      suspendRevocation: () => {
        holdRevoke = () => {};
      },
    });
  }
  if (redeem) {
    const { verifyRelayRedemption } = await import('./verify-relay-redemption.ts');
    const phone = await verifyRelayRedemption(stack, run, first.relay);
    const firstPin = {
      request_id: first.requestId,
      code_id: null,
      peer_id: phone.peerId,
      peer_key: phone.peerKey,
      psk: null,
    };
    try {
      await phone.paired;
    } finally {
      phone.close();
    }
    await app.cleanup();
    app = await launch();
    assert.notEqual(app.server.port, 8399);
    base = `http://127.0.0.1:${app.server.port}`;
    const fromTerminal = await verifyRelayRedemption(stack, run, terminal.value.relay);
    const secondPin = {
      request_id: null,
      code_id: terminal.value.codeId,
      peer_id: fromTerminal.peerId,
      peer_key: fromTerminal.peerKey,
      psk: null,
    };
    try {
      await fromTerminal.paired;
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
    await cancel(next.requestId);
    const cancelled = await verifyRelayRedemption(stack, run, next.relay);
    try {
      assert.equal(
        await Promise.race([cancelled.paired, delay(6000, 'unpaired', { signal })]),
        'unpaired',
        'the cancelled target must never pair'
      );
    } finally {
      cancelled.close();
    }
    const persisted = new Database(dbPath, { readonly: true });
    try {
      const readPin = persisted.prepare(`SELECT request_id, code_id, peer_id, peer_key, psk
        FROM relay_qr_joins WHERE credential_id = ? AND peer_id IS NOT NULL`);
      assert.deepEqual(readPin.get(first.relay.credential_id), firstPin);
      assert.deepEqual(readPin.get(terminal.value.relay.credential_id), secondPin);
      assert.equal(readPin.get(next.relay.credential_id), null);
    } finally {
      persisted.close();
    }
    process.stdout.write(
      'Verified relay activation and durable peer pins for 2 scanned invitations across a daemon restart. Cancelled invitations: 1. Cancelled pins: 0.\n'
    );
  }
  if (grants || confirmation) {
    const { verifyRelayRedemption } = await import('./verify-relay-redemption.ts');
    const { connectProofPhone } = await import('./verify-relay-phone.ts');
    const phone = await verifyRelayRedemption(stack, run, first.relay);
    try {
      await phone.paired;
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
      const rebound = await pair('bind', { ticket: first.ticket, phoneKey });
      assert.equal(rebound.status, 200, 'retry a bind whose reply was lost');
      assert.deepEqual(await rebound.json(), {
        ok: true,
        requestId,
        bindNonce,
        expiresAt: first.expiresAt,
      });
      const signature = sign(
        null,
        Buffer.from(`${requestId}:${bindNonce}`),
        key.privateKey
      ).toString('base64url');
      const completed = await pair('complete', { requestId, phoneKey, signature });
      assert.equal(completed.status, 200);
      const owner = await completed.json();
      app.db
        .getDatabase()
        .prepare('UPDATE pairing_requests SET expires_at = ? WHERE id = ?')
        .run(Date.now() - 1, requestId);
      await app.cleanup();
      app = await launch();
      base = `http://127.0.0.1:${app.server.port}`;
      const recovered = await pair('complete', { requestId, phoneKey, signature, attempt: 1 });
      assert.equal(recovered.status, 200, 'recover an address grant on its original claim');
      const replacement = await recovered.json();
      assert.equal(replacement.deviceId, owner.deviceId);
      assert.equal(replacement.credential === owner.credential, false);
      assert.equal(
        (await pair('complete', { requestId, phoneKey, signature, attempt: 1 })).status,
        409
      );
      owner.credential = replacement.credential;
      const hello = (token: string) =>
        fetch(`${base}/ws`, { headers: { authorization: `Bearer ${token}` }, signal });
      if (confirmation) {
        const socket = new ClientSocket(base.replace('http:', 'ws:') + '/ws', {
          headers: { authorization: `Bearer ${replacement.credential}` },
        });
        try {
          await once(socket, 'open', { signal });
        } finally {
          socket.close();
        }
        assert.equal(
          (await pair('complete', { requestId, phoneKey, signature, attempt: 2 })).status,
          409,
          'successful address auth closes grant recovery'
        );
      }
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
      const read = (sql: string, value: string) => {
        const db = new Database(dbPath, { readonly: true });
        try {
          return db.prepare(sql).get(value);
        } finally {
          db.close();
        }
      };
      const pin = (credential: string) =>
        read('SELECT 1 FROM relay_qr_joins WHERE credential_id = ?', credential);
      const outbox = (peerId: string) =>
        read('SELECT 1 FROM relay_revocations WHERE peer_id = ?', peerId);
      const device = (id: string) =>
        read('SELECT revoked_at, relay_credential_id FROM paired_devices WHERE id = ?', id);
      const post = (url: string, body: object, token?: string) =>
        new Request(url, {
          method: 'POST',
          body: JSON.stringify(body),
          headers: token ? { authorization: `Bearer ${token}` } : {},
          signal,
        });
      const hash = (value: string) => createHash('sha256').update(value).digest('hex');
      const addressCode = (await door('device.pair.create', combined)).value;
      const addressClaim = {
        code: addressCode.code,
        name: 'Address phone',
        requestId: randomBytes(16).toString('hex'),
      };
      const sendCode = (claim: typeof addressClaim & { attempt?: number }) =>
        fetch(post(`${base}/pair`, claim));
      assert.equal((await sendCode(addressClaim)).status, 403);
      assert(
        (
          await door('device.pair.approve', {
            codeId: addressCode.codeId,
            confirmCode: pairConfirmCode(hash(addressClaim.code), hash(addressClaim.requestId)),
          })
        ).value.ok
      );
      const addressGrant = await sendCode(addressClaim);
      assert.equal(addressGrant.status, 200);
      const addressDevice = await addressGrant.json();
      app.db
        .getDatabase()
        .prepare('UPDATE pairing_codes SET expires_at = ? WHERE id = ?')
        .run(Date.now() - 1, addressCode.codeId);
      assert.equal(
        (
          await sendCode({
            ...addressClaim,
            requestId: randomBytes(16).toString('hex'),
            attempt: 1,
          })
        ).status,
        401
      );
      const addressRetry = await sendCode({ ...addressClaim, attempt: 1 });
      assert.equal(addressRetry.status, 200);
      const addressRecovered = await addressRetry.json();
      assert.equal(addressRecovered.deviceId, addressDevice.deviceId);
      const timestamp = app.db
        .getDatabase()
        .prepare('UPDATE paired_devices SET created_at = ? WHERE id = ?');
      timestamp.run(Date.now() - 24 * 60 * 60_000, addressDevice.deviceId);
      assert.equal((await sendCode({ ...addressClaim, attempt: 2 })).status, 401);
      timestamp.run(Date.now(), addressDevice.deviceId);
      const authenticateAddress = (token: string) =>
        fetch(post(`${base}/pair2/request`, {}, token));
      assert.equal((await authenticateAddress(addressDevice.credential)).status, 403);
      if (!confirmation)
        assert.equal((await authenticateAddress(addressRecovered.credential)).status, 200);
      assert.deepEqual(device(owner.deviceId), { revoked_at: null, relay_credential_id: null });
      const ticket = await (await secureRequest()).json();
      const relayPhone = await verifyRelayRedemption(stack, run, ticket.relay);
      const codePhone = await verifyRelayRedemption(stack, run, terminal.value.relay);
      try {
        await relayPhone.paired;
        await codePhone.paired;
        const relayLink = await connectProofPhone(relayPhone);
        const codeLink = await connectProofPhone(codePhone);
        const peer = (qr: typeof first.relay, peerId: string) => ({
          host: new URL(qr.core_url).host,
          credential: qr.credential_id,
          peerId,
        });
        const relayPeer = peer(ticket.relay, relayPhone.peerId);
        const codePeer = peer(terminal.value.relay, codePhone.peerId);
        const db = app.db.gateway;
        const v2 = createPair2Route({
          db,
          limiter: createPairingLimiter(),
          now: Date.now,
          authenticate: createUpgradeAuthenticator({ db: () => db, now: Date.now }),
        });
        const relayBound = await v2(
          post('http://relay/pair2/bind', {
            ticket: ticket.ticket,
            phoneKey,
          }),
          null,
          relayPeer
        );
        assert.equal(relayBound.status, 200);
        const boundRequest = await relayBound.json();
        const approved = await fetch(
          post(
            `${base}/pair2/approve`,
            {
              requestId: boundRequest.requestId,
            },
            owner.credential
          )
        );
        assert.equal(approved.status, 200);
        const relayClaim = {
          requestId: boundRequest.requestId,
          phoneKey,
          signature: sign(
            null,
            Buffer.from(`${boundRequest.requestId}:${boundRequest.bindNonce}`),
            key.privateKey
          ).toString('base64url'),
        };
        const complete = () => post('http://relay/pair2/complete', relayClaim);
        assert.equal((await v2(complete(), null, codePeer)).status, 403);
        const relayGrant = await relayLink.http('POST', '/pair2/complete', relayClaim);
        assert.equal(relayGrant.status, 200);
        const relayDevice = (await relayGrant.json()).deviceId;
        assert.deepEqual(device(relayDevice), {
          revoked_at: null,
          relay_credential_id: relayPeer.credential,
        });
        app.db
          .getDatabase()
          .prepare('UPDATE pairing_requests SET expires_at = ? WHERE id = ?')
          .run(Date.now() - 1, relayClaim.requestId);
        const relayStatus = await relayLink.http(
          'GET',
          `/pair2/status?requestId=${relayClaim.requestId}`
        );
        assert.equal(relayStatus.status, 200);
        assert.equal(relayStatus.json().state, 'granted');
        assert.equal((await pair('complete', { ...relayClaim, attempt: 2 })).status, 409);
        const relayRetry = await relayLink.http('POST', '/pair2/complete', {
          ...relayClaim,
          attempt: 2,
        });
        assert.equal(relayRetry.status, 200);
        assert.equal(relayRetry.json().deviceId, relayDevice);
        assert.equal(
          (await relayLink.http('POST', '/pair2/complete', { ...relayClaim, attempt: 1 })).status,
          409
        );
        assert.equal(
          (
            await relayLink.http('POST', '/pair2/complete', {
              ...relayClaim,
              signature: 'a'.repeat(86),
              attempt: 3,
            })
          ).status,
          409
        );

        const v1 = createPairRoute({
          repo: new DevicePairingRepository(app.db.getDatabase()),
          limiter: createPairingLimiter(),
          now: Date.now,
          waits: createPairWaits(),
        });
        const pairingCode = terminal.value;
        const codeClaim = {
          code: pairingCode.code,
          name: 'Proof phone',
          requestId: randomBytes(16).toString('hex'),
        };
        const redeemCode = () => post('http://relay/pair', codeClaim);
        assert.equal((await v1(redeemCode(), relayPeer)).status, 401);
        assert.equal((await v1(redeemCode(), codePeer)).status, 403);
        const confirmCode = pairConfirmCode(hash(codeClaim.code), hash(codeClaim.requestId));
        const codeApproval = await door('device.pair.approve', {
          codeId: pairingCode.codeId,
          confirmCode,
        });
        assert.deepEqual(codeApproval.value, { ok: true });
        const codeGrant = await codeLink.http('POST', '/pair', codeClaim);
        assert.equal(codeGrant.status, 200);
        const codeDevice = (await codeGrant.json()).deviceId;
        assert.deepEqual(device(codeDevice), {
          revoked_at: null,
          relay_credential_id: codePeer.credential,
        });
        app.db
          .getDatabase()
          .prepare('UPDATE pairing_codes SET expires_at = ? WHERE id = ?')
          .run(Date.now() - 1, pairingCode.codeId);
        assert.equal((await sendCode({ ...codeClaim, attempt: 2 })).status, 401);
        const codeRetry = await codeLink.http('POST', '/pair', { ...codeClaim, attempt: 2 });
        assert.equal(codeRetry.status, 200);
        assert.equal(codeRetry.json().deviceId, codeDevice);
        assert.equal(
          (await codeLink.http('POST', '/pair', { ...codeClaim, attempt: 1 })).status,
          401
        );
        if (confirmation) {
          await codeLink.auth(relayRetry.json().credential, { refused: true });
          assert.deepEqual(
            read('SELECT last_seen_at FROM paired_devices WHERE id = ?', relayDevice),
            { last_seen_at: null },
            'a credential presented by the wrong Relay peer must leave the device unconfirmed'
          );
          const latest = await relayLink.http('POST', '/pair2/complete', {
            ...relayClaim,
            attempt: 3,
          });
          assert.equal(latest.status, 200, 'recovery remains open after a refused auth');
          await relayLink.auth(latest.json().credential);
          timestamp.run(Date.now() - 24 * 60 * 60_000, owner.deviceId);
          timestamp.run(Date.now() - 24 * 60 * 60_000, relayDevice);
          timestamp.run(Date.now() - 24 * 60 * 60_000, addressDevice.deviceId);
          timestamp.run(Date.now() - 24 * 60 * 60_000, codeDevice);
          assert.equal(
            (await hello(addressRecovered.credential)).status,
            401,
            'the address credential stops authenticating at the deadline'
          );
          await app.cleanup();
          app = await launch();
          base = `http://127.0.0.1:${app.server.port}`;
          assert.equal((await hello(replacement.credential)).status, 204);
          assert.deepEqual(device(relayDevice), {
            revoked_at: null,
            relay_credential_id: relayPeer.credential,
          });
          for (const id of [addressDevice.deviceId, codeDevice]) {
            const row = device(id) as { revoked_at: number | null; relay_credential_id: null };
            assert(row.revoked_at, 'the expired grant is revoked after restart');
            assert.equal(row.relay_credential_id, null);
          }
          assert.equal(pin(codePeer.credential), null);
          await codePhone.waitForRevocation();
          while (outbox(codePeer.peerId)) await delay(30, undefined, { signal });
          process.stdout.write(
            'Successful confirmations: 2 (Address and Relay). Wrong-peer refusals preserving recovery: 1. Expired grants revoked: 2. Relay revocations acknowledged: 1.\n'
          );
        } else {
          await relayLink.auth(relayRetry.json().credential);
          await codeLink.auth(codeRetry.json().credential);
          process.stdout.write(
            'Recovered grants after code or ticket expiry: 4 (v1 and v2 over address and Relay). Stale attempts refused: 3. Attempts refused at 24 hours: 1. Recovered credentials authenticated: 4.\n'
          );

          const attempted = Promise.withResolvers<string>();
          holdRevoke = attempted.resolve;
          assert.deepEqual((await door('device.revoke', { deviceId: relayDevice })).value, {
            ok: true,
          });
          assert.equal(
            await Promise.race([attempted.promise, delay(5000, 'timeout', { signal })]),
            relayPeer.peerId
          );
          assert.equal(pin(relayPeer.credential), null);
          assert(outbox(relayPeer.peerId), 'failed revocation remains queued');
          const revoked = device(relayDevice) as { revoked_at: number; relay_credential_id: null };
          assert(revoked.revoked_at);
          assert.equal(revoked.relay_credential_id, null);
          holdRevoke = undefined;
          const relayClosed = relayPhone.waitForRevocation();
          assert.equal(
            await Promise.race([
              relayClosed.then(() => 'closed'),
              delay(8000, 'timeout', { signal }),
            ]),
            'closed',
            'the relay must disconnect the revoked phone without a daemon restart'
          );
          while (outbox(relayPeer.peerId)) await delay(30, undefined, { signal });

          const resetAttempt = Promise.withResolvers<string>();
          holdRevoke = resetAttempt.resolve;
          assert((await door('device.reset_human', {})).value.ok);
          assert.equal(
            await Promise.race([resetAttempt.promise, delay(5000, 'timeout', { signal })]),
            codePeer.peerId
          );
          assert.equal(pin(codePeer.credential), null);
          const reset = device(codeDevice) as { revoked_at: number; relay_credential_id: null };
          assert(reset.revoked_at);
          assert.equal(reset.relay_credential_id, null);
          assert(outbox(codePeer.peerId), 'failed reset revocation remains queued');
          await app.cleanup();
          app = undefined;
          assert(outbox(codePeer.peerId), 'reset revocation survives shutdown');
          holdRevoke = undefined;
          app = await launch();
          base = `http://127.0.0.1:${app.server.port}`;
          await codePhone.waitForRevocation();
          while (outbox(codePeer.peerId)) await delay(30, undefined, { signal });
          process.stdout.write(
            'Relay-bound grants: 2. Wrong-peer refusals: 2. Relay revocations acknowledged: 2 (one on the same link, one after restart).\n'
          );
        }
      } finally {
        relayPhone.close();
        codePhone.close();
      }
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
    await verifyRelayEnrollmentPage(run, credential, first.relay, resolve(entry));
  }
  process.stdout.write(
    `Verified combined QR fields on trusted HTTPS and the local terminal, plus address pairing on plain HTTP and before the account signs in. Registrations: ${counts.registrations}. Invitations after the account token expired: 2.\n`
  );
} finally {
  await app?.cleanup();
  process.stdout.write('Stopped the isolated daemon\n');
}
process.exit(process.exitCode ?? 0);
