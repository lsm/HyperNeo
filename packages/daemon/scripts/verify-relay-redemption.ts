import assert from 'node:assert/strict';
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { joinInviter, type NewPair, type RelayRoutes, RelaySession } from 'hyperneo-relay';
import { startRelayEndpoint } from '../src/lib/relay/relay-endpoint.ts';
import type { RelayQrFields } from '../src/lib/relay/relay-enrollment.ts';
import { type RelayStack, seedNodeList } from './relay-v1-stack.ts';

const bytes = (hex: string) => Buffer.from(hex, 'hex');
const raw = (key: KeyObject) =>
  createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(-32);

export function createProofPhone() {
  const signing = generateKeyPairSync('ed25519').privateKey;
  const encryption = generateKeyPairSync('x25519').privateKey;
  return { signing, encryption, local: createHash('sha256').update(raw(signing)).digest() };
}

export async function verifyRelayRedemption(
  stack: RelayStack,
  run: string,
  qr: RelayQrFields,
  { signing, encryption, local } = createProofPhone()
) {
  const signal = AbortSignal.timeout(50_000);
  const directory = join(run, 'phones', local.toString('hex').slice(0, 12));
  seedNodeList(stack, directory);
  const signed = (domain: string, ...fields: Uint8Array[]) =>
    sign(null, Buffer.concat([Buffer.from(domain), ...fields]), signing).toString('hex');
  const staticSeed = encryption.export({ type: 'pkcs8', format: 'der' }).subarray(-32);
  const ready = Promise.withResolvers<RelayRoutes>();
  let receive = (_node: Uint8Array, _wire: Uint8Array) => {};
  const endpoint = startRelayEndpoint({
    directory,
    coreUrl: new URL(qr.core_url),
    signingKey: signing,
    onEnvelope: (node, wire) => receive(node, wire),
    onRoutes: ready.resolve,
  });
  const credential = bytes(qr.credential_id);
  const redemption = await endpoint.core.redeemJoinCredential({
    credential_id: qr.credential_id,
    r: qr.r,
    signing_public_key: raw(signing).toString('hex'),
    encryption_public_key: raw(encryption).toString('hex'),
    key_binding_signature: signed('relay-v0/key-binding\0', raw(encryption)),
    p_signature: signed('relay-v0/pair\0', credential, bytes(qr.e_id), local),
  })(signal);
  assert.equal(redemption.status, 201, redemption.body.toString());
  await endpoint.renew();
  const routes = await ready.promise;
  const pairing = Promise.withResolvers<NewPair>();
  const joining = await joinInviter({
    routes,
    store: endpoint.store,
    ticket: bytes(JSON.parse(redemption.body.toString()).pending_ticket),
    firstSentAt: redemption.firstSentAt,
    inviter: { signingKey: bytes(qr.e_signing_key), encryptionKey: bytes(qr.e_encryption_key) },
    psk: bytes(qr.p),
    staticSeed,
    onFailed: (code) => pairing.reject(new Error(`pairing failed: ${code}`)),
    onPaired: pairing.resolve,
  });
  receive = (node, wire) => void joining.receive(node, wire);
  let session: RelaySession | undefined;
  return {
    peerId: local.toString('hex'),
    peerKey: raw(encryption).toString('hex'),
    paired: pairing.promise,
    async openTunnel() {
      const pair = await pairing.promise;
      session?.close();
      const chunks: Buffer[] = [];
      let streams = 0;
      let empty = 0;
      let wake = Promise.withResolvers<void>();
      const until = async (done: () => boolean) => {
        while (!done()) {
          signal.throwIfAborted();
          wake = Promise.withResolvers();
          await Promise.race([wake.promise, delay(200)]);
        }
      };
      const opened = new RelaySession(routes, {
        ...pair,
        peer: pair.peerKey,
        staticSeed,
        savePeerCertificate() {},
        onData(chunk) {
          if (chunk.length) chunks.push(Buffer.from(chunk));
          else empty++;
          wake.resolve();
        },
        onRestart() {
          streams++;
          chunks.length = 0;
          wake.resolve();
        },
      });
      session = opened;
      await until(() => streams > 0);
      const first = streams;
      return {
        send: (body: Uint8Array) => void opened.send(body).catch(() => {}),
        async read() {
          await until(() => chunks.length > 0);
          return chunks.shift()!;
        },
        notices: () => empty,
        waitForClose: () => until(() => streams > first),
        close: () => opened.close(),
      };
    },
    async registerApns(token: string) {
      const register = () => endpoint.core.registerAPNSToken(credential, bytes(token))(signal);
      let reply = await register();
      while (reply.status === 403) {
        await delay(200, undefined, { signal });
        reply = await register();
      }
      assert.equal(reply.status, 200, reply.body.toString());
    },
    async takeNotices() {
      const reply = await endpoint.core.takeNotifications()(signal);
      assert.equal(reply.status, 200, reply.body.toString());
      return JSON.parse(reply.body.toString()).notices as string[];
    },
    async waitForRevocation() {
      while (endpoint.status().state !== 'offline') {
        await endpoint.renew();
        if (endpoint.status().state !== 'offline') await delay(200, undefined, { signal });
      }
      assert.deepEqual(endpoint.status(), {
        state: 'offline',
        lastError: 'The Relay endpoint was revoked.',
      });
    },
    status: endpoint.status,
    renew: endpoint.renew,
    close() {
      session?.close();
      joining.close();
      endpoint.stop();
    },
  };
}
