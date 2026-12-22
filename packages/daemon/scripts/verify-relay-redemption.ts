import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { on, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { beginPair, beginSession } from 'hyperneo-relay';
import type { RelayQrFields } from '../src/lib/relay/relay-enrollment.ts';
import {
  challengeResponse,
  readRelayEnvelope,
  relayEnvelope,
} from '../src/lib/relay/relay-wire.ts';

export function createProofPhone() {
  const signing = generateKeyPairSync('ed25519');
  const encryption = generateKeyPairSync('x25519');
  const signingKey = signing.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const encryptionKey = encryption.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const local = createHash('sha256').update(signingKey).digest();
  return { signing, encryption, signingKey, encryptionKey, local };
}

export async function verifyRelayRedemption(
  origin: string,
  qr: RelayQrFields,
  beforeConfirm?: () => Promise<void>,
  { signing, encryption, signingKey, encryptionKey, local } = createProofPhone()
) {
  const bytes = (hex: string) => Buffer.from(hex, 'hex');
  const endpoint = bytes(qr.e_id);
  const pair = [bytes(qr.credential_id), endpoint, local] as const;
  const record = Buffer.concat([Buffer.from('relay-v0/pair\0'), ...pair]);
  const proof = sign(null, record, signing.privateKey);
  const binding = Buffer.concat([Buffer.from('relay-v0/key-binding\0'), encryptionKey]);
  const signal = AbortSignal.timeout(12_000);
  const redeem = () =>
    fetch(`${origin}/v1/join-credentials/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal,
      body: JSON.stringify({
        credential_id: qr.credential_id,
        r: qr.r,
        signing_public_key: signingKey.toString('hex'),
        encryption_public_key: encryptionKey.toString('hex'),
        key_binding_signature: sign(null, binding, signing.privateKey).toString('hex'),
        p_signature: proof.toString('hex'),
      }),
    });
  const redeemed = await redeem();
  assert.equal(redeemed.status, 201, 'phone redeems the QR with the relay');
  await redeemed.body?.cancel();

  const socket = new WebSocket(`${origin.replace('http:', 'ws:')}/v1/connect`);
  socket.binaryType = 'arraybuffer';
  const inbox = on(socket, 'message', { signal, close: ['close'] });
  async function read() {
    const next = await inbox.next();
    assert(!next.done, 'phone relay socket closed');
    return (next.value[0] as MessageEvent<string | ArrayBuffer>).data;
  }
  const readControl = async () => JSON.parse(String(await read()));
  try {
    const challenge = await readControl();
    assert.equal(challenge.type, 'challenge');
    socket.send(challengeResponse(local, signing.privateKey, challenge.challenge));
    assert.deepEqual(await readControl(), { type: 'ready' });
    const pending = await beginPair({
      pair,
      staticSeed: encryption.privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32),
      peer: bytes(qr.e_encryption_key),
      signingKey: signing.privateKey,
      psk: bytes(qr.p),
    });
    try {
      const sendFirst = async () => {
        socket.send(relayEnvelope(local, endpoint, 1, pending.message1));
        return read();
      };
      let response = await sendFirst();
      while (typeof response === 'string' && JSON.parse(response).code === 'peer_offline') {
        await delay(50, undefined, { signal });
        response = await sendFirst();
      }
      assert(response instanceof ArrayBuffer, `Daemon did not answer pairing: ${String(response)}`);
      const frame = readRelayEnvelope(Buffer.from(response), local);
      assert(
        frame?.peer.equals(endpoint) && frame.kind === 1,
        'daemon answers the pairing handshake'
      );
      const confirmation = pending.finish(frame.body);
      await beforeConfirm?.();
      socket.send(relayEnvelope(local, endpoint, 2, confirmation));
    } finally {
      pending.close();
    }
    const eKey = createPublicKey({
      format: 'der',
      type: 'spki',
      key: bytes(`302a300506032b6570032100${qr.e_signing_key}`),
    });
    return {
      async openTunnel() {
        const opening = await beginSession({
          pair,
          staticSeed: encryption.privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32),
          peer: bytes(qr.e_encryption_key),
        });
        const send = (kind: number, body: Uint8Array) =>
          socket.send(relayEnvelope(local, endpoint, kind, body));
        const receive = async (kind: number) => {
          for (;;) {
            const response = await read();
            assert(response instanceof ArrayBuffer, String(response));
            const frame = readRelayEnvelope(Buffer.from(response), local);
            assert(frame?.peer.equals(endpoint));
            if (kind === 3 && frame.kind === 2) continue;
            assert.equal(frame.kind, kind);
            return frame.body;
          }
        };
        try {
          send(1, opening.message1);
          const session = opening.finish(await receive(1));
          return {
            send: (body: Uint8Array) => {
              for (const frame of session.seal(body)) send(2, frame);
            },
            read: async () => session.open(await receive(2)),
            waitForClose: () => receive(3),
            close: () => opening.close(),
          };
        } catch (error) {
          opening.close();
          throw error;
        }
      },
      peerId: local.toString('hex'),
      peerKey: encryptionKey.toString('hex'),
      signal,
      async repeatRedemption() {
        const response = await redeem();
        if (response.status === 409) {
          assert.equal((await response.json()).code, 'credential_used');
        } else {
          assert.equal(response.status, 201);
          await response.body?.cancel();
        }
      },
      async readPair() {
        socket.send(JSON.stringify({ type: 'get_pair', credential_id: qr.credential_id }));
        const answer = await readControl();
        assert(
          ['pair_pending', 'pair_active'].includes(answer.type),
          'relay returned a pair record'
        );
        if (answer.type !== 'pair_active') return false;
        assert.equal(answer.record.slice(0, 320), Buffer.concat([...pair, proof]).toString('hex'));
        assert(
          verify(null, record, eKey, bytes(answer.record.slice(320))),
          'verify the active relay record'
        );
        return true;
      },
      async registerApns(token: string) {
        socket.send(
          JSON.stringify({ type: 'register_apns', credential_id: qr.credential_id, token })
        );
        assert.deepEqual(await readControl(), { type: 'apns_registered' });
      },
      close: () => socket.close(),
      waitForClose: () => once(socket, 'close', { signal }),
    };
  } catch (error) {
    socket.close();
    throw error;
  }
}

export async function checkActivation(phone: Awaited<ReturnType<typeof verifyRelayRedemption>>) {
  while (!(await phone.readPair())) await delay(30, undefined, { signal: phone.signal });
}
