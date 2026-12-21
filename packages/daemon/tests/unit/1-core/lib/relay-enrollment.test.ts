import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { relayEnrollmentFor } from '../../../../src/lib/relay/relay-enrollment.ts';
import { Database } from '../../../../src/storage/database.ts';
import { createReactiveDatabase } from '../../../../src/storage/reactive-database.ts';
import { PairingRequestRepository } from '../../../../src/storage/repositories/pairing-request-repository.ts';
import {
  commitRelayQrPin,
  readLiveRelayQr,
} from '../../../../src/storage/repositories/relay-qr-repository.ts';

describe('relayEnrollmentFor', () => {
  let data: string;
  let tokenFile: string;
  const databases: Database[] = [];
  const origin = 'https://relay.example';

  beforeEach(async () => {
    data = await mkdtemp(join(tmpdir(), 'relay-enrollment-'));
    tokenFile = join(data, 'account-token');
    await writeFile(tokenFile, 'synthetic-initial-token', { mode: 0o600 });
    vi.stubEnv('HYPERNEO_DATA_DIR', data);
    vi.stubEnv('HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE', tokenFile);
    vi.stubEnv('HYPERNEO_RELAY_ORIGIN', origin);
  });

  afterEach(async () => {
    await Promise.all(databases.splice(0).map((db) => db.close()));
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(data, { recursive: true, force: true });
  });

  async function createStore() {
    const db = new Database(':memory:');
    databases.push(db);
    await db.initialize(createReactiveDatabase(db));
    const draft = (now = Date.now()) =>
      new PairingRequestRepository(db.getDatabase()).createRequest(now);
    return { db, draft };
  }

  it.each([
    'http://relay.example',
    'https://relay.example:8443',
    'https://user@relay.example',
    'https://relay.example/path',
  ])('rejects the relay origin %s before issuing', (value) => {
    vi.stubEnv('HYPERNEO_RELAY_ORIGIN', value);
    expect(relayEnrollmentFor(new Database(':memory:'))).toBeUndefined();
  });

  function observeRelay() {
    let nextId = 0;
    const requests: { url: string; authorization: string | null }[] = [];
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      requests.push({
        url: url.href,
        authorization: new Headers(init.headers).get('authorization'),
      });
      if (url.pathname === '/v1/endpoints') {
        const body = JSON.parse(String(init.body)) as { signing_public_key: string };
        return Response.json({
          endpoint_id: createHash('sha256')
            .update(Buffer.from(body.signing_public_key, 'hex'))
            .digest('hex'),
        });
      }
      if (url.pathname === '/v1/join-credentials')
        return Response.json({ credential_id: String(++nextId).padStart(64, '0') });
      throw new Error('unexpected relay request');
    });
    return requests;
  }

  it('reuses registration and reads the current token for each invitation', async () => {
    const requests = observeRelay();
    const { db, draft } = await createStore();
    const first = (await relayEnrollmentFor(db)!.issue(draft()))!;
    await writeFile(tokenFile, 'synthetic-rotated-token');
    const second = (await relayEnrollmentFor(db)!.issue(draft()))!;

    expect(second.e_id).toBe(first.e_id);
    expect(second.credential_id).not.toBe(first.credential_id);
    expect(requests).toEqual([
      { url: `${origin}/v1/endpoints`, authorization: 'Bearer synthetic-initial-token' },
      { url: `${origin}/v1/join-credentials`, authorization: 'Bearer synthetic-initial-token' },
      { url: `${origin}/v1/join-credentials`, authorization: 'Bearer synthetic-rotated-token' },
    ]);
  });

  it('converges on one durable endpoint when initial key writes race', async () => {
    observeRelay();
    const first = await createStore();
    const second = await createStore();
    const [left, right] = await Promise.all([
      relayEnrollmentFor(first.db)!.issue(first.draft()),
      relayEnrollmentFor(second.db)!.issue(second.draft()),
    ]);
    expect(right).toMatchObject({
      e_id: left!.e_id,
      e_signing_key: left!.e_signing_key,
      e_encryption_key: left!.e_encryption_key,
    });
    const reopened = await createStore();
    const afterRestart = await relayEnrollmentFor(reopened.db)!.issue(reopened.draft());
    expect(afterRestart?.e_id).toBe(left!.e_id);
    expect((await readdir(data)).sort()).toEqual(['account-token', 'relay-endpoint.json']);
  });

  it('does not return a relay invite after its local target was cancelled', async () => {
    observeRelay();
    const { db, draft } = await createStore();
    const target = draft();
    new PairingRequestRepository(db.getDatabase()).cancelRequest(target.requestId, Date.now());
    expect(await relayEnrollmentFor(db)!.issue(target)).toBeUndefined();
  });

  it('allows a replacement phone invitation at the previous ticket expiry', async () => {
    observeRelay();
    const { db, draft } = await createStore();
    const now = Date.now();
    const target = draft(now - 1000);
    const enrollment = relayEnrollmentFor(db)!;
    const first = (await enrollment.issue(target))!;
    const replacement = (await enrollment.issue(draft(now)))!;
    const peer = {
      host: first.relay_host,
      peerId: 'ab'.repeat(32),
      peerKey: 'cd'.repeat(32),
      signature: 'ef'.repeat(64),
    };
    expect(
      await db.gateway.run(commitRelayQrPin, { ...peer, credential: first.credential_id, now })
    ).toBe(true);
    const confirmReplacement = (now: number) =>
      db.gateway.run(commitRelayQrPin, { ...peer, credential: replacement.credential_id, now });
    expect(await confirmReplacement(target.expiresAt - 1)).toBe(false);
    expect(await confirmReplacement(target.expiresAt)).toBe(true);
    expect(
      await db.gateway.run(readLiveRelayQr, { host: peer.host, now: target.expiresAt })
    ).toEqual([
      {
        credential_id: replacement.credential_id,
        peer_id: peer.peerId,
        psk: null,
        signature: peer.signature,
      },
    ]);
  });
});
