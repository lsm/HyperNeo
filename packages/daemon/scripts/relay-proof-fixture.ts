import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { on, once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { beginPair, replyPair } from 'hyperneo-relay';
import {
  challengeResponse,
  readRelayEnvelope,
  relayEnvelope,
} from '../src/lib/relay/relay-wire.ts';

export async function createRelayProofFixture(nodeEntrypoint: string, run: string) {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.HOME, join(run, 'home'));
  assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
  const signal = AbortSignal.timeout(30_000);
  const token = randomBytes(32).toString('hex');
  const config = join(run, 'accounts.json');
  writeFileSync(
    config,
    JSON.stringify([{ id: 'proof', token, enabled: true, maxConnections: 4 }]),
    {
      mode: 0o600,
    }
  );

  const child = spawn('node', [resolve(nodeEntrypoint), join(run, 'relay.db'), config], {
    env: {
      NODE_ENV: 'test',
      HOME: join(run, 'home'),
      TMPDIR: join(run, 'tmp'),
      PATH: process.env.PATH,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const relayExit = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest();

  function endpoint() {
    const signing = generateKeyPairSync('ed25519');
    const encryption = generateKeyPairSync('x25519');
    const signingKey = signing.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
    const peer = encryption.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
    return {
      id: digest(signingKey),
      key: signing.privateKey,
      seed: encryption.privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32),
      peer,
      registration: {
        signing_public_key: signingKey.toString('hex'),
        encryption_public_key: peer.toString('hex'),
        key_binding_signature: sign(
          null,
          Buffer.concat([Buffer.from('relay-v0/key-binding\0'), peer]),
          signing.privateKey
        ).toString('hex'),
      },
    };
  }

  function connect(url: string) {
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    const inbox = on(socket, 'message', { close: ['close'], signal });
    return {
      socket,
      async read() {
        const item = await inbox.next();
        assert(!item.done, 'relay socket closed');
        return (item.value[0] as MessageEvent<string | ArrayBuffer>).data;
      },
    };
  }

  async function ready(link: ReturnType<typeof connect>, identity: ReturnType<typeof endpoint>) {
    const challenge = JSON.parse(String(await link.read()));
    assert.equal(challenge.type, 'challenge');
    link.socket.send(challengeResponse(identity.id, identity.key, challenge.challenge));
    assert.deepEqual(JSON.parse(String(await link.read())), { type: 'ready' });
  }

  let phone: WebSocket | undefined;
  let registrar: WebSocket | undefined;
  try {
    const result = await Promise.race([once(lines, 'line', { signal }), relayExit.then(() => [])]);
    assert.match(String(result[0]), /^http:\/\/127\.0\.0\.1:\d+$/);
    const base = String(result[0]);
    const ws = base.replace('http:', 'ws:') + '/v1/connect';
    const e = endpoint();
    const p = endpoint();

    async function post(path: string, body: object) {
      const response = await fetch(base + path, {
        method: 'POST',
        signal,
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      });
      const reply = await response.json();
      assert.equal(response.status, 201, `${path} returned ${JSON.stringify(reply)}`);
      return reply;
    }

    await post('/v1/endpoints', e.registration);
    const r = randomBytes(32);
    const { credential_id } = await post('/v1/join-credentials', {
      endpoint_id: e.id.toString('hex'),
      redemption_hash: digest(r).toString('hex'),
    });
    const credential = Buffer.from(credential_id, 'hex');
    const tuple = [credential, e.id, p.id] as const;
    const record = Buffer.concat([Buffer.from('relay-v0/pair\0'), ...tuple]);
    const pSignature = sign(null, record, p.key);
    await post('/v1/join-credentials/redeem', {
      credential_id,
      r: r.toString('hex'),
      ...p.registration,
      p_signature: pSignature.toString('hex'),
    });
    const registration = connect(ws);
    registrar = registration.socket;
    await ready(registration, e);
    const client = connect(ws);
    phone = client.socket;
    await ready(client, p);
    const payload = async (
      link: ReturnType<typeof connect>,
      to: Buffer,
      from: Buffer,
      kind: number
    ) => {
      const data = await link.read();
      assert(data instanceof ArrayBuffer, String(data));
      const reply = readRelayEnvelope(Buffer.from(data), to);
      assert(reply?.peer.equals(from));
      assert.equal(reply.kind, kind);
      return reply.body;
    };
    const psk = randomBytes(32);
    const invitation = await beginPair({
      pair: tuple,
      staticSeed: p.seed,
      peer: e.peer,
      signingKey: p.key,
      psk,
    });
    let signature: Buffer;
    try {
      phone.send(relayEnvelope(p.id, e.id, 1, invitation.message1));
      const response = await replyPair(
        {
          pair: tuple,
          staticSeed: e.seed,
          signingKey: e.key,
          pendingSignature: pSignature,
          psk,
        },
        await payload(registration, e.id, p.id, 1)
      );
      try {
        registrar.send(relayEnvelope(e.id, p.id, 1, response.message2));
        const confirmation = invitation.finish(await payload(client, p.id, e.id, 1));
        phone.send(relayEnvelope(p.id, e.id, 2, confirmation));
        const pinned = response.confirm(await payload(registration, e.id, p.id, 2));
        assert.deepEqual(pinned.peer, p.peer);
        signature = pinned.signature;
      } finally {
        response.close();
      }
    } finally {
      invitation.close();
    }
    registrar.send(
      JSON.stringify({
        type: 'activate_pair',
        credential_id,
        p_id: p.id.toString('hex'),
        e_signature: signature.toString('hex'),
      })
    );
    assert.equal(JSON.parse(String(await registration.read())).type, 'pair_active');
    const registrarClosed = once(registrar, 'close', { signal });
    registrar.close();
    await registrarClosed;

    return {
      e,
      p,
      ws,
      credential,
      tuple,
      signal,
      phone,
      receive: (kind: number) => payload(client, p.id, e.id, kind),
      stop: cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }

  async function cleanup() {
    phone?.close();
    registrar?.close();
    child.kill();
    await relayExit;
  }
}
