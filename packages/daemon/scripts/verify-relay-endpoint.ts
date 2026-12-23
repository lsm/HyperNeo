import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import tls from 'node:tls';
import {
  invitePeer,
  joinInviter,
  RelaySession,
  type NewPair,
  type RelayRoutes,
} from 'hyperneo-relay';
import { startRelayEndpoint } from '../src/lib/relay/relay-endpoint.ts';

const [stackFile, directory] = process.argv.slice(2);
const run = resolve(directory);
const stack = JSON.parse(await readFile(stackFile, 'utf8')) as {
  ca: string;
  core_key: string;
  core_url: string;
  node_list: string;
  register_url: string;
  sockets: Record<string, string>;
};
const signal = AbortSignal.timeout(28_000);
const deadline = setTimeout(() => {
  process.stderr.write('Relay endpoint proof timed out\n');
  process.exit(1);
}, 30_000);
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

function open(
  name: string,
  who: Identity,
  onEnvelope?: (node: Uint8Array, wire: Uint8Array) => void,
  failures = 0
) {
  const ready = Promise.withResolvers<RelayRoutes>();
  const endpoint = startRelayEndpoint({
    directory: join(run, 'data', name),
    coreUrl: new URL(stack.core_url),
    signingKey: who.signing,
    trust: { trusted: [bytes(stack.core_key)], snapshot: bytes(stack.node_list) },
    open: (url) => new WebSocket(stack.sockets[new URL(url).port]),
    onEnvelope,
    onRoutes(routes) {
      if (failures-- > 0) throw new Error('synthetic callback failure');
      ready.resolve(routes);
    },
  });
  return { ...endpoint, routes: ready.promise };
}
async function reach(endpoint: ReturnType<typeof open>, state: string) {
  while (endpoint.status().state !== state) await delay(20, undefined, { signal });
}
const created = ({ status, body }: { status: number; body: Buffer }) => {
  assert.equal(status, 201, body.toString());
  return JSON.parse(body.toString()) as Record<string, string>;
};

const daemon = identity();
let receive = (_node: Uint8Array, _wire: Uint8Array) => {};
let e = open('daemon', daemon, (node, wire) => receive(node, wire));
await reach(e, 'signed-out');
const registered = await fetch(stack.register_url, {
  method: 'POST',
  body: JSON.stringify(daemon.registration),
  signal,
});
assert.equal(registered.status, 201);
await e.renew();
assert.deepEqual(e.status(), { state: 'connected' });
process.stdout.write('Unregistered endpoint: signed-out. After registration: connected.\n');

const [r, psk] = [randomBytes(32), randomBytes(32)];
const { credential_id } = created(await e.core.issueJoinCredential(hash(r))(signal));
const credentialId = bytes(credential_id);
const failed = (code: string) => {
  throw new Error(`pairing failed: ${code}`);
};
const eRoutes = await e.routes;
const ePair = Promise.withResolvers<NewPair>();
const heard = Promise.withResolvers<string>();
let eSession: RelaySession | undefined;
const inviting = invitePeer({
  routes: eRoutes,
  credentialId,
  psk,
  staticSeed: daemon.staticSeed,
  onFailed: failed,
  onPaired(pair) {
    eSession = new RelaySession(eRoutes, {
      ...pair,
      peer: pair.peerKey,
      staticSeed: daemon.staticSeed,
      savePeerCertificate() {},
      onData: (chunk) => heard.resolve(Buffer.from(chunk).toString()),
    });
    ePair.resolve(pair);
  },
});
receive = (node, wire) => void inviting.receive(node, wire);

const handset = identity();
let phoneReceive = (_node: Uint8Array, _wire: Uint8Array) => {};
const p = open('phone', handset, (node, wire) => phoneReceive(node, wire));
await reach(p, 'signed-out');
const redemption = await p.core.redeemJoinCredential({
  credential_id,
  r: hex(r),
  ...handset.registration,
  p_signature: handset.signed('relay-v0/pair\0', credentialId, daemon.id, handset.id),
})(signal);
const { pending_ticket } = created(redemption);
await p.renew();
const pRoutes = await p.routes;
const pPair = Promise.withResolvers<NewPair>();
const joining = await joinInviter({
  routes: pRoutes,
  store: p.store,
  ticket: bytes(pending_ticket),
  firstSentAt: redemption.firstSentAt,
  inviter: { signingKey: daemon.signingKey, encryptionKey: daemon.encryptionKey },
  psk,
  staticSeed: handset.staticSeed,
  onFailed: failed,
  onPaired: pPair.resolve,
});
phoneReceive = (node, wire) => void joining.receive(node, wire);
const phonePair = await pPair.promise;
assert.equal(hex(phonePair.record), hex((await ePair.promise).record));
const pSession = new RelaySession(pRoutes, {
  ...phonePair,
  peer: phonePair.peerKey,
  staticSeed: handset.staticSeed,
  savePeerCertificate() {},
  onData() {},
});
await pSession.send(Buffer.from('hello from the phone'));
assert.equal(await heard.promise, 'hello from the phone');
await e.core.reportPair(phonePair.record, signal);
process.stdout.write('Paired phones: 1. Messages acknowledged through the nodes: 1.\n');
inviting.close();
pSession.close();
eSession?.close();
e.stop();

e = open('daemon', daemon, undefined, 1);
await reach(e, 'retrying');
await reach(e, 'connected');
await e.routes;
process.stdout.write('Restarted endpoint: connected on the retry after its callback failed.\n');
const revoked = await e.core.revoke(handset.id)(signal);
assert.equal(revoked.status, 200, revoked.body.toString());
await p.renew();
assert.deepEqual(p.status(), { state: 'offline', lastError: 'The Relay endpoint was revoked.' });
process.stdout.write('Phone revoked by the daemon: offline and stopped.\n');
p.stop();
e.stop();
clearTimeout(deadline);
process.exit(0);
