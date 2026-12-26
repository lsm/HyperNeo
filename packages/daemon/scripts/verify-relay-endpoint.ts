import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import tls from 'node:tls';
import { subscribeToStructuredLogs } from '@hyperneo/shared/logger';
import { joinInviter, RelaySession, type NewPair, type RelayRoutes } from 'hyperneo-relay';
import type { UpgradeIdentity } from '../src/lib/pairing/upgrade-auth.ts';
import { createUpgradeAuthenticator } from '../src/lib/pairing/upgrade-auth.ts';
import { createPairRoute } from '../src/lib/pairing/pair-route.ts';
import { createPairWaits } from '../src/lib/pairing/pair-waits.ts';
import { createPair2Route } from '../src/lib/pairing/pair2-route.ts';
import { createPairingLimiter } from '../src/lib/pairing/pairing-limiter.ts';
import { startRelayEndpoint } from '../src/lib/relay/relay-endpoint.ts';
import { startRelayPairs } from '../src/lib/relay/relay-pairs.ts';
import { createRelayHttp } from '../src/lib/relay/relay-routes.ts';
import {
  decideTunnelHeader,
  encodeTunnelMessage,
  TunnelReader,
} from '../src/lib/relay/tunnel-frames.ts';
import { Database } from '../src/storage/database.ts';
import type { DbGateway } from '../src/storage/db-gateway/db-gateway.ts';
import { createReactiveDatabase } from '../src/storage/reactive-database.ts';
import { DevicePairingRepository } from '../src/storage/repositories/device-pairing-repository.ts';
import { PairingRequestRepository } from '../src/storage/repositories/pairing-request-repository.ts';
import {
  readLiveRelayQr,
  recordRelayQr,
  type RelayQrTarget,
} from '../src/storage/repositories/relay-qr-repository.ts';

const [stackFile, ...proofArgs] = process.argv.slice(2);
const run = resolve(proofArgs.at(-1)!);
const watchdog = proofArgs.includes('--watchdog');
const stack = JSON.parse(await readFile(stackFile, 'utf8')) as {
  ca: string;
  core_key: string;
  core_url: string;
  node_list: string;
  register_url: string;
  sockets: Record<string, string>;
};
const signal = AbortSignal.timeout(58_000);
const deadline = setTimeout(() => {
  process.stderr.write('Relay endpoint proof timed out\n');
  process.exit(1);
}, 60_000);
const bytes = (value: string) => Buffer.from(value, 'hex');
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest();
tls.setDefaultCACertificates([stack.ca]);

function identity() {
  const signing = generateKeyPairSync('ed25519').privateKey;
  const encryption = generateKeyPairSync('x25519').privateKey;
  const raw = (key: typeof signing) =>
    createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(-32);
  const signed = (domain: string, ...fields: Uint8Array[]) =>
    hex(sign(null, Buffer.concat([Buffer.from(domain), ...fields]), signing));
  return {
    signing,
    signed,
    id: hash(raw(signing)),
    signingKey: raw(signing),
    encryptionKey: raw(encryption),
    staticSeed: encryption.export({ type: 'pkcs8', format: 'der' }).subarray(-32),
    registration: {
      signing_public_key: hex(raw(signing)),
      encryption_public_key: hex(raw(encryption)),
      key_binding_signature: signed('relay-v0/key-binding\0', raw(encryption)),
    },
  };
}
type Identity = ReturnType<typeof identity>;

const coreUrl = new URL(stack.core_url);
const relay = {
  coreUrl,
  trust: { trusted: [bytes(stack.core_key)], snapshot: bytes(stack.node_list) },
  open: (url: string) => new WebSocket(stack.sockets[new URL(url).port]),
};
const created = ({ status, body }: { status: number; body: Buffer }) => {
  assert.equal(status, 201, body.toString());
  return JSON.parse(body.toString()) as Record<string, string>;
};
async function reach(endpoint: { status(): { state: string } }, state: string) {
  while (endpoint.status().state !== state) await delay(20, undefined, { signal });
}

const daemon = identity();
const database = new Database(join(run, 'data', 'daemon.db'));
await database.initialize(createReactiveDatabase(database));
const db = database.gateway;
const authenticate = createUpgradeAuthenticator({ db: () => db, now: Date.now });
const limiter = createPairingLimiter();
const http = createRelayHttp(
  createPairRoute({
    repo: new DevicePairingRepository(database.getDatabase()),
    limiter,
    now: Date.now,
    waits: createPairWaits(),
  }),
  createPair2Route({ db, limiter, now: Date.now, authenticate }),
  async () => null,
  async () => null
);
const sockets = { opened: 0, closed: 0 };
let push = (_body: string) => {};
const daemonSockets: WebSocket[] = [];
let network = 'first';
const marks: { message: unknown; metadata: Record<string, unknown> }[] = [];
subscribeToStructuredLogs(({ module, message, metadata }) => {
  if (
    (module === 'hyperneo:daemon:relay-phone' || module === 'hyperneo:daemon:relay-pairs') &&
    metadata
  )
    marks.push({ message, metadata });
});
function start(failReads = 0) {
  const gateway = new Proxy(db, {
    get(target, key) {
      if (key !== 'run') return Reflect.get(target, key);
      return (...args: Parameters<DbGateway['run']>) => {
        if (args[0] === readLiveRelayQr && failReads-- > 0)
          return Promise.reject(new Error('synthetic database failure'));
        return target.run(...args);
      };
    },
  });
  return startRelayPairs<UpgradeIdentity>({
    ...relay,
    open(url: string) {
      const socket = relay.open(url);
      daemonSockets.push(socket);
      return socket;
    },
    network: () => network,
    db: gateway,
    directory: join(run, 'data'),
    signingKey: daemon.signing,
    staticSeed: daemon.staticSeed,
    handlers: {
      http,
      async authenticate(credential, pin) {
        if (!pin.deviceId) return { reason: 'refused' };
        const request = new Request('http://relay/ws', {
          headers: { host: 'relay', authorization: `Bearer ${credential}` },
        });
        const device = await authenticate(request, null, true, {
          deviceId: pin.deviceId,
          credentialId: hex(pin.credential),
        });
        return device ? { value: device } : { reason: 'refused' };
      },
      handlers: {
        open(socket) {
          sockets.opened++;
          push = (body) => void socket.send(body);
        },
        close: () => void sockets.closed++,
        async message(socket, body) {
          if (body.includes('"slow"')) await delay(500);
          socket.send(body);
        },
      },
    },
  });
}

let pairs = start();
await reach(pairs, 'signed-out');
const registered = await fetch(stack.register_url, {
  method: 'POST',
  body: JSON.stringify(daemon.registration),
  signal,
});
assert.equal(registered.status, 201);
await pairs.renew();
assert.deepEqual(pairs.status(), { state: 'connected' });
process.stdout.write('Unregistered endpoint: signed-out. After registration: connected.\n');

const { host } = coreUrl;
const saved = async () => db.run(readLiveRelayQr, { host, now: Date.now() });

async function pairPhone(name: string, target: RelayQrTarget) {
  const [r, psk] = [randomBytes(32), randomBytes(32)];
  const { credential_id } = created(await pairs.core.issueJoinCredential(hash(r))(signal));
  const invitation = { credential: credential_id, psk: hex(psk) };
  assert(await db.run(recordRelayQr, { host, now: Date.now(), target, ...invitation }));
  pairs.invite(invitation);

  const handset = identity();
  let receive = (_node: Uint8Array, _wire: Uint8Array) => {};
  const ready = Promise.withResolvers<RelayRoutes>();
  const endpoint = startRelayEndpoint({
    ...relay,
    directory: join(run, 'data', name),
    signingKey: handset.signing,
    onEnvelope: (node, wire) => receive(node, wire),
    onRoutes: ready.resolve,
  });
  await reach(endpoint, 'signed-out');
  const credentialId = bytes(credential_id);
  const redemption = await endpoint.core.redeemJoinCredential({
    credential_id,
    r: hex(r),
    ...handset.registration,
    p_signature: handset.signed('relay-v0/pair\0', credentialId, daemon.id, handset.id),
  })(signal);
  const { pending_ticket } = created(redemption);
  await endpoint.renew();
  const routes = await ready.promise;
  const paired = Promise.withResolvers<NewPair>();
  const joining = await joinInviter({
    routes,
    store: endpoint.store,
    ticket: bytes(pending_ticket),
    firstSentAt: redemption.firstSentAt,
    inviter: { signingKey: daemon.signingKey, encryptionKey: daemon.encryptionKey },
    psk,
    staticSeed: handset.staticSeed,
    onFailed: (code) => paired.reject(new Error(`pairing failed: ${code}`)),
    onPaired: paired.resolve,
  });
  receive = (node, wire) => void joining.receive(node, wire);
  const pair = await paired.promise;
  const row = (await saved()).find((join) => join.credential_id === credential_id);
  assert(row);
  assert.deepEqual([row.record, row.pair_secret], [hex(pair.record), hex(pair.pairSecret)]);
  assert.equal(row.psk, null);
  return { credential: credential_id, handset, endpoint, routes, pair };
}

const ticket = new PairingRequestRepository(database.getDatabase()).createRequest(Date.now());
let phone = await pairPhone('phone', { requestId: ticket.requestId });
process.stdout.write('Phone told it is paired: 1. Pair already saved by the daemon: yes.\n');

type Frame = { type: number; body: string };
let authenticated = false;
let streams = 0;
let inbox: Frame[] = [];
let arrived = Promise.withResolvers<void>();
const createReader = () =>
  new TunnelReader(
    (type, size) =>
      decideTunnelHeader(
        authenticated ? 'authenticated' : 'unauthenticated',
        'toPhone',
        type,
        size
      ),
    () => true,
    (type, body) => {
      if (type === 2) authenticated = JSON.parse(body).ok === true;
      inbox.push({ type, body });
      arrived.resolve();
    }
  );
let reader = createReader();
const openSession = () =>
  new RelaySession(phone.routes, {
    ...phone.pair,
    peer: phone.pair.peerKey,
    staticSeed: phone.handset.staticSeed,
    savePeerCertificate() {},
    onData(chunk) {
      void reader.read(chunk).catch((error: Error) => {
        inbox.push({ type: 0, body: `tunnel refused: ${error.message}` });
        arrived.resolve();
      });
    },
    onRestart() {
      streams++;
      authenticated = false;
      inbox = [];
      reader = createReader();
    },
  });
let session = openSession();
async function take() {
  while (!inbox.length) {
    signal.throwIfAborted();
    arrived = Promise.withResolvers();
    await Promise.race([arrived.promise, delay(200)]);
  }
  return inbox.shift()!;
}
const tell = (type: 1 | 2 | 3, body: unknown) =>
  void session.send(encodeTunnelMessage(type, JSON.stringify(body))).catch(() => {});
async function request(path: string, body: object) {
  const encoded = Buffer.from(JSON.stringify(body)).toString('base64');
  tell(1, { id: path, method: 'POST', path, body: encoded });
  const { type, body: text } = await take();
  assert.equal(type, 1);
  const reply = JSON.parse(text);
  assert.equal(reply.status, 200, text);
  return JSON.parse(Buffer.from(reply.body, 'base64').toString());
}
async function signIn(credential: string) {
  tell(2, credential);
  assert.deepEqual(await take(), { type: 2, body: '{"ok":true}' });
}
async function echo(length: number) {
  const text = 'x'.repeat(length);
  tell(3, text);
  const reply = await take();
  assert.equal(reply.type, 3);
  assert.equal(JSON.parse(reply.body), text);
}

const deviceKey = generateKeyPairSync('ed25519');
const phoneKey = createPublicKey(deviceKey.privateKey)
  .export({ type: 'spki', format: 'der' })
  .subarray(-32)
  .toString('base64url');
const { requestId, bindNonce } = await request('/pair2/bind', {
  ticket: ticket.ticket,
  phoneKey,
  name: 'Relay phone',
});
const proof = sign(null, Buffer.from(`${requestId}:${bindNonce}`), deviceKey.privateKey);
const grant = await request('/pair2/complete', {
  requestId,
  phoneKey,
  signature: proof.toString('base64url'),
});
await signIn(grant.credential);
await echo(20);
if (watchdog) {
  await delay(1_000, undefined, { signal });
  phone.endpoint.stop();
  const detached = Promise.withResolvers<Record<string, unknown>>();
  const unsubscribe = subscribeToStructuredLogs(({ module, message, metadata }) => {
    if (
      module === 'hyperneo:daemon:relay-pairs' &&
      message === 'Relay phone detached' &&
      metadata?.reason === 'acknowledgment_timeout'
    )
      detached.resolve(metadata);
  });
  push('"waiting for acknowledgment"');
  const diagnostic = await Promise.race([
    detached.promise,
    delay(35_000, undefined, { signal }).then(() => {
      throw new Error('No acknowledgment timeout diagnostic');
    }),
  ]);
  unsubscribe();
  assert.equal(diagnostic.acknowledgmentTimeoutMs, 30_000);
  assert(Number(diagnostic.lastAcknowledgmentAgeMs) >= 30_000);
  process.stdout.write(`Watchdog detach: ${JSON.stringify(diagnostic)}\n`);
  session.close();
  pairs.stop();
  await database.close();
  clearTimeout(deadline);
  process.exit(0);
}
await echo(5 * 1024 * 1024);
assert.deepEqual(sockets, { opened: 1, closed: 0 });
process.stdout.write('Device granted over the relay: 1. Echoed messages: 20 bytes and 5 MiB.\n');

for (const method of ['slow', 'quick']) tell(3, { method });
for (const method of ['slow', 'quick'])
  assert.equal(JSON.parse((await take()).body).method, method);
const waited = marks.find(
  ({ metadata }) => metadata.method === 'quick' && metadata.behind === 'slow'
);
assert(waited, JSON.stringify(marks));
assert(Number(waited.metadata.waitMs) >= 300, JSON.stringify(waited));
process.stdout.write(`Queued hub message: ${JSON.stringify(waited.metadata)}\n`);

async function outage(change: boolean) {
  await delay(1_500, undefined, { signal });
  for (const socket of daemonSockets.splice(0)) socket.close();
  const cut = Date.now();
  await delay(100);
  if (change) network = `${network} moved`;
  await echo(20);
  return Date.now() - cut;
}
const unnoticed = await outage(false);
const noticed = await outage(true);
process.stdout.write(
  `Daemon node sockets closed, next echo: ${unnoticed} ms, with a network change ${noticed} ms.\n`
);
assert(unnoticed >= 4_000 && noticed < 3_000);

const before = streams;
pairs.stop();
assert(marks.some(({ message }) => message === 'Relay hub message waits'));
assert.deepEqual(sockets, { opened: 1, closed: 1 });
pairs = start(1);
await reach(pairs, 'retrying');
await reach(pairs, 'connected');
while (streams === before) await delay(20, undefined, { signal });
await signIn(grant.credential);
await echo(20);
process.stdout.write('Restarted daemon: retried a failed read, then the saved phone signed in.\n');

const resumed = streams;
const beforePhoneRestart = marks.length;
session.close();
await delay(500);
push('"written for the closed app"');
session = openSession();
while (streams < resumed + 2) await delay(20, undefined, { signal });
await signIn(grant.credential);
await echo(20);
const restarted = marks
  .slice(beforePhoneRestart)
  .find(
    ({ message, metadata }) =>
      message === 'Relay phone detached' && metadata.reason === 'stream_generation_changed'
  );
assert(restarted, 'Missing stream restart diagnostic');
assert(
  restarted.metadata.lastAcknowledgmentAgeMs === null ||
    typeof restarted.metadata.lastAcknowledgmentAgeMs === 'number'
);
process.stdout.write(`Restarted phone app: ${JSON.stringify(restarted.metadata)}\n`);

const refusals = streams;
tell(1, { id: 'refused', method: 'GET', path: '/hello' });
while (streams === refusals) await delay(20, undefined, { signal });
await signIn(grant.credential);
await echo(20);
process.stdout.write('Disallowed path: stream restarted and the phone signed in again.\n');

const linked = () =>
  (
    database
      .getDatabase()
      .prepare('SELECT relay_credential_id AS id FROM paired_devices WHERE id = ?')
      .get(grant.deviceId) as { id: string }
  ).id;
const previous = phone;
phone = await pairPhone('new-phone', { deviceId: grant.deviceId });
assert.equal(linked(), previous.credential);
await echo(20);
const replaced = streams;
session.close();
session = openSession();
while (streams < replaced + 2) await delay(20, undefined, { signal });
await signIn(grant.credential);
await echo(20);
assert.equal(linked(), phone.credential);
assert.deepEqual(
  (await saved()).map((join) => join.credential_id),
  [phone.credential]
);
previous.endpoint.stop();
process.stdout.write('Paired again: the old pair worked until the phone used the new one.\n');

const devices = new DevicePairingRepository(database.getDatabase());
assert(devices.revokeDevice(grant.deviceId, Date.now()));
assert.deepEqual(await saved(), []);
const opened = sockets.opened;
tell(3, 'after revocation');
while (sockets.closed < opened) await delay(20, undefined, { signal });
const revokedAt = streams;
tell(2, grant.credential);
await delay(3_000);
assert.deepEqual([sockets.opened, streams, inbox], [opened, revokedAt, []]);
process.stdout.write('Revoked device: pair deleted, tunnel closed, sign-in ignored.\n');

const revoked = await pairs.core.revoke(phone.handset.id)(signal);
assert.equal(revoked.status, 200, revoked.body.toString());
await phone.endpoint.renew();
assert.deepEqual(phone.endpoint.status(), {
  state: 'offline',
  lastError: 'The Relay endpoint was revoked.',
});
process.stdout.write('Phone revoked by the daemon: offline and stopped.\n');
session.close();
phone.endpoint.stop();
pairs.stop();
await database.close();
clearTimeout(deadline);
process.exit(0);
