import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { RelayQrFields } from '../src/lib/relay/relay-enrollment.ts';
import { Database } from '../src/storage/sqlite-compat.ts';
import { connectProofPhone } from './verify-relay-phone.ts';
import { checkActivation, verifyRelayRedemption } from './verify-relay-redemption.ts';

export async function verifyRelayDevice({
  origin,
  base,
  dbPath,
  run,
  ticket,
  door,
  restart,
}: {
  origin: string;
  base: () => string;
  dbPath: string;
  run: string;
  ticket: string;
  door: (name: string, input: object) => Promise<{ value: { ok: boolean } }>;
  restart: () => Promise<void>;
}) {
  const keyPath = join(run, 'hub.key');
  const certificatePath = join(run, 'hub.crt');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
      '-keyout',
      keyPath,
      '-out',
      certificatePath,
    ],
    { stdio: 'ignore' }
  );
  const ca = readFileSync(certificatePath);
  const proxy = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    tls: { cert: ca, key: readFileSync(keyPath) },
    async fetch(request) {
      const headers = new Headers(request.headers);
      headers.set('host', 'proof.example');
      headers.set('x-forwarded-proto', 'https');
      return await fetch(new URL(new URL(request.url).pathname, base()), {
        method: request.method,
        headers,
        body: request.body,
      });
    },
  });
  const signal = AbortSignal.timeout(30_000);
  const post = (address: string, path: string, input: object, credential?: string) =>
    fetch(address + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(credential === undefined ? {} : { authorization: `Bearer ${credential}` }),
      },
      body: JSON.stringify(input),
      signal,
      tls: { ca },
    });
  const hub = `https://localhost:${proxy.port}`;
  const read = (sql: string, ...params: string[]) => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return db.prepare(sql).get(...params);
    } finally {
      db.close();
    }
  };
  const owned: (() => void)[] = [];
  const send = WebSocket.prototype.send;
  let dropActivation: string | undefined;
  const dropped = Promise.withResolvers<void>();
  WebSocket.prototype.send = function (body) {
    if (
      dropActivation &&
      typeof body === 'string' &&
      body.includes('"activate_pair"') &&
      body.includes(dropActivation)
    ) {
      dropped.resolve();
      return;
    }
    send.call(this, body);
  };
  try {
    const key = generateKeyPairSync('ed25519');
    const phoneKey = key.publicKey
      .export({ type: 'spki', format: 'der' })
      .subarray(-32)
      .toString('base64url');
    const bound = await post(hub, '/pair2/bind', { ticket, phoneKey, name: 'Address phone' });
    assert.equal(bound.status, 200);
    const { requestId, bindNonce } = await bound.json();
    const completed = await post(hub, '/pair2/complete', {
      requestId,
      phoneKey,
      signature: sign(null, Buffer.from(`${requestId}:${bindNonce}`), key.privateKey).toString(
        'base64url'
      ),
    });
    assert.equal(completed.status, 200);
    const { deviceId, credential } = await completed.json();
    const issue = async () => {
      const response = await post(hub, '/relay/enroll', { deviceId: 'ignored' }, credential);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return (await response.json()).relay as RelayQrFields;
    };
    assert.equal((await post(base(), '/relay/enroll', {}, credential)).status, 403);
    assert.equal((await post(hub, '/relay/enroll', {})).status, 403);
    assert.equal((await post(hub, '/relay/enroll', {}, 'unknown')).status, 403);

    const invitationRow = (id: string) =>
      read(
        'SELECT device_id, device_expires_at, psk FROM relay_qr_joins WHERE credential_id = ?',
        id
      );
    const stale = await issue();
    for (let attempt = 0; attempt < 3; attempt++) await issue();
    const before = Date.now();
    const first = await issue();
    const draft = invitationRow(first.credential_id) as {
      device_id: string;
      device_expires_at: number;
    };
    assert.equal(draft.device_id, deviceId);
    assert(draft.device_expires_at >= before + 600_000);
    assert(draft.device_expires_at <= Date.now() + 600_000);
    assert.equal(invitationRow(stale.credential_id), null);
    const limited = await post(hub, '/relay/enroll', {}, credential);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');

    const track = async (qr: RelayQrFields, beforeConfirm?: () => Promise<void>) => {
      const phone = await verifyRelayRedemption(origin, qr, beforeConfirm);
      owned.push(phone.close);
      return phone;
    };
    const binding = () =>
      read('SELECT relay_credential_id FROM paired_devices WHERE id = ?', deviceId);
    const authorize = async (phone: Awaited<ReturnType<typeof track>>) => {
      const link = await connectProofPhone(phone);
      owned.push(link.close);
      await link.auth(credential);
      return link;
    };
    dropActivation = first.credential_id;
    const firstPhone = await track(first);
    await Promise.race([
      dropped.promise,
      delay(5_000, undefined, { signal }).then(() => assert.fail('No activation to drop')),
    ]);
    assert.deepEqual(binding(), { relay_credential_id: first.credential_id });
    assert.equal(await firstPhone.readPair(), false);
    dropActivation = undefined;
    await restart();
    await firstPhone.repeatRedemption();
    await checkActivation(firstPhone);
    const firstLink = await authorize(firstPhone);

    const replaced = await issue();
    let replacement: RelayQrFields | undefined;
    const superseded = await track(replaced, async () => {
      replacement = await issue();
    });
    await superseded.waitForClose();
    assert.equal(invitationRow(replaced.credential_id), null);
    assert.deepEqual(binding(), { relay_credential_id: first.credential_id });

    assert(replacement);
    const secondPhone = await track(replacement);
    const retired = firstLink.waitForClose();
    await checkActivation(secondPhone);
    await retired;
    await authorize(secondPhone);
    assert.equal(invitationRow(first.credential_id), null);
    assert.deepEqual(binding(), { relay_credential_id: replacement.credential_id });

    const raced = await issue();
    const racingPhone = await track(raced, async () => {
      assert.deepEqual((await door('device.revoke', { deviceId })).value, { ok: true });
    });
    await racingPhone.waitForClose();
    while ((read('SELECT count(*) AS count FROM relay_revocations') as { count: number }).count > 0)
      await delay(25, undefined, { signal });
    assert.deepEqual(binding(), { relay_credential_id: null });
    assert.deepEqual(
      read('SELECT count(*) AS count FROM relay_qr_joins WHERE device_id = ?', deviceId),
      { count: 0 }
    );
    assert.equal((await post(hub, '/relay/enroll', {}, credential)).status, 403);
    process.stdout.write(
      'HTTPS /relay/enroll: 1 address device authenticated on 2 Relay pins. Activation recovered: 1. Superseded and revoked confirmations refused: 2. Remaining device invitations and revocation rows: 0.\n'
    );
  } finally {
    WebSocket.prototype.send = send;
    for (const close of owned.reverse()) close();
    proxy.stop(true);
  }
}
