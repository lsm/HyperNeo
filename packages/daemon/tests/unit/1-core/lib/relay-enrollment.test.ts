import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveRelayAccount } from '../../../../src/lib/relay/relay-account.ts';
import { loginRelayDevice } from '../../../../src/lib/relay/relay-device-login.ts';
import { relayEnrollmentFor } from '../../../../src/lib/relay/relay-enrollment.ts';
import { Database } from '../../../../src/storage/database.ts';
import { createReactiveDatabase } from '../../../../src/storage/reactive-database.ts';
import { PairingRequestRepository } from '../../../../src/storage/repositories/pairing-request-repository.ts';
import {
  commitRelayQrPin,
  readLiveRelayQr,
} from '../../../../src/storage/repositories/relay-qr-repository.ts';

const relay = vi.hoisted(() => ({
  registered: new Set<string>(),
  issued: 0,
  invited: [] as string[],
  unreachable: false,
  attempts: 0,
}));

vi.mock('hyperneo-relay', async () => {
  const { createHash, createPublicKey } = await import('node:crypto');
  type KeyObject = import('node:crypto').KeyObject;
  const reply = (status: number, body: object) => ({
    status,
    body: Buffer.from(JSON.stringify(body)),
  });
  return {
    recoverLists: async () => {
      relay.attempts++;
      if (relay.unreachable) throw new Error('unreachable');
    },
    RelayListStore: class {},
    RelayRoutes: class {
      renew() {}
      close() {}
    },
    RelaySession: class {},
    invitePeer: ({ credentialId }: { credentialId: Buffer }) => {
      relay.invited.push(credentialId.toString('hex'));
      return { receive: () => false, close() {} };
    },
    RelayCoreClient: class {
      endpoint: string;
      constructor(_url: URL, signingKey: KeyObject) {
        const spki = createPublicKey(signingKey).export({ type: 'spki', format: 'der' });
        this.endpoint = createHash('sha256').update(spki.subarray(-32)).digest('hex');
      }
      signed(status: number, body: object) {
        return async () =>
          relay.registered.has(this.endpoint)
            ? reply(status, body)
            : reply(401, { code: 'authentication_failed' });
      }
      renewCertificate() {
        return this.signed(201, { certificate: '01' });
      }
      issueJoinCredential() {
        return this.signed(201, { credential_id: String(++relay.issued).padStart(64, '0') });
      }
      resumePairReports = async () => {};
      reportPair = async () => {};
    },
  };
});

describe('relayEnrollmentFor', () => {
  let data: string;
  let tokenFile: string;
  const databases: Database[] = [];
  const running: { stop(): void }[] = [];
  const origin = 'https://relay.example';

  beforeEach(async () => {
    relay.registered.clear();
    relay.issued = relay.invited.length = 0;
    relay.unreachable = false;
    relay.attempts = 0;
    data = await mkdtemp(join(tmpdir(), 'relay-enrollment-'));
    tokenFile = join(data, 'account-token');
    await writeFile(tokenFile, 'synthetic-initial-token', { mode: 0o600 });
    vi.stubEnv('HYPERNEO_DATA_DIR', data);
    vi.stubEnv('HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE', tokenFile);
    vi.stubEnv('HYPERNEO_RELAY_ORIGIN', origin);
  });

  afterEach(async () => {
    for (const enrollment of running.splice(0)) enrollment.stop();
    await Promise.all(databases.splice(0).map((db) => db.close()));
    vi.useRealTimers();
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
    const enrollment = relayEnrollmentFor(db)!;
    running.push(enrollment);
    enrollment.start({
      authenticate: async () => ({ reason: 'refused' }),
      handlers: { open() {}, close() {}, message() {} },
      http: async () => undefined,
    });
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

  function observeRelay(oauth?: (url: URL, init: RequestInit) => Response) {
    const requests: { url: string; authorization: string | null }[] = [];
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      requests.push({
        url: url.href,
        authorization: new Headers(init.headers).get('authorization'),
      });
      if (oauth && url.pathname.startsWith('/oauth/')) return oauth(url, init);
      if (url.pathname !== '/v1/endpoints') throw new Error('unexpected relay request');
      const { signing_public_key } = JSON.parse(String(init.body)) as Record<string, string>;
      const endpoint_id = createHash('sha256')
        .update(Buffer.from(signing_public_key, 'hex'))
        .digest('hex');
      relay.registered.add(endpoint_id);
      return Response.json({ endpoint_id });
    });
    return requests;
  }

  it('creates a pairing invitation after the account from device login has expired', async () => {
    vi.stubEnv('HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE', undefined);
    const accessToken = randomUUID();
    const deviceCode = randomUUID();
    const verificationUri = `${origin}/oauth/device`;
    const requests = observeRelay((url, init) => {
      expect(init.method).toBe('POST');
      const form = new URLSearchParams(String(init.body));
      expect(form.get('client_id')).toBe('test-cli');
      if (url.pathname === '/oauth/device/code') {
        return Response.json({
          device_code: deviceCode,
          user_code: 'TEST-CODE',
          verification_uri: verificationUri,
          expires_in: 30,
          interval: 1,
        });
      }
      expect(url.pathname).toBe('/oauth/token');
      expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
      expect(form.get('device_code')).toBe(deviceCode);
      return Response.json({ access_token: accessToken, token_type: 'Bearer', expires_in: 60 });
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    const present = vi.fn();
    await loginRelayDevice({
      origin: new URL(origin),
      clientId: 'test-cli',
      directory: data,
      present,
      signal: new AbortController().signal,
    });
    expect(present).toHaveBeenCalledExactlyOnceWith(verificationUri, 'TEST-CODE');
    expect((await stat(join(data, 'relay-account.json'))).mode & 0o777).toBe(0o600);

    vi.setSystemTime(Date.now() + 61_000);
    const { db, draft } = await createStore();
    const enrollment = relayEnrollmentFor(db)!;
    const invitation = (await enrollment.issue(draft()))!;
    expect(invitation).toMatchObject({ version: 1, core_url: origin });
    expect(invitation).not.toHaveProperty('relay_host');
    await vi.waitFor(() => expect(relay.invited).toEqual([invitation.credential_id]));
    expect(requests).toEqual([
      { url: `${origin}/oauth/device/code`, authorization: null },
      { url: `${origin}/oauth/token`, authorization: null },
      { url: `${origin}/v1/endpoints`, authorization: `Bearer ${accessToken}` },
    ]);
  });

  it('registers once and keeps issuing invitations after the account token is gone', async () => {
    const requests = observeRelay();
    const { db, draft } = await createStore();
    const enrollment = relayEnrollmentFor(db)!;
    const first = (await enrollment.issue(draft()))!;
    await rm(tokenFile);
    const second = (await enrollment.issue(draft()))!;

    expect(second.e_id).toBe(first.e_id);
    expect(second.credential_id).not.toBe(first.credential_id);
    expect(requests).toEqual([
      { url: `${origin}/v1/endpoints`, authorization: 'Bearer synthetic-initial-token' },
    ]);
    await vi.waitFor(async () => expect(await enrollment.status()).toEqual({ state: 'connected' }));
  });

  it('asks for a phone before the first registration and for sign-in without an account', async () => {
    const enrollment = relayEnrollmentFor((await createStore()).db)!;
    expect(await enrollment.status()).toMatchObject({ state: 'offline' });
    await rm(tokenFile);
    expect(await enrollment.status()).toEqual({ state: 'signed-out' });
  });

  it('counts as signed out until an account is saved, whatever the link says', async () => {
    vi.stubEnv('HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE', undefined);
    vi.stubGlobal('fetch', async () => {
      throw new Error('unreachable');
    });
    const failed = relayEnrollmentFor(new Database(':memory:'))!;
    await expect(
      failed.registerAccount('synthetic', new AbortController().signal)
    ).rejects.toThrow();
    relay.unreachable = true;
    const enrollment = relayEnrollmentFor((await createStore()).db)!;
    await vi.waitFor(() => expect(relay.attempts).toBeGreaterThan(0));
    expect(await enrollment.status()).toEqual({ state: 'signed-out' });

    await saveRelayAccount(data, { origin, accessToken: 'synthetic', expiresAt: 0 });
    await vi.waitFor(async () =>
      expect(await enrollment.status()).toMatchObject({ state: 'retrying' })
    );
  });

  it('leaves the relay untouched when a QR is asked for before sign-in', async () => {
    const requests = observeRelay();
    await rm(tokenFile);
    vi.stubEnv('HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE', undefined);
    const { db, draft } = await createStore();
    await expect(relayEnrollmentFor(db)!.issue(draft())).rejects.toThrow(
      'Sign in to Relay with hyperneo remote login'
    );
    expect(requests).toEqual([]);
    expect(await readdir(data)).toEqual([]);
  });

  it('reports a broken endpoint file without failing replies', async () => {
    await writeFile(join(data, 'relay-endpoint.json'), 'broken');
    const enrollment = relayEnrollmentFor((await createStore()).db)!;
    await expect(
      enrollment.sendReply({
        conversationId: 'conversation',
        publicationId: 'reply',
        fullText: 'Done.',
      })
    ).resolves.toBeUndefined();
    await vi.waitFor(async () =>
      expect(await enrollment.status()).toEqual({
        state: 'offline',
        lastError: 'Could not start the Relay connection.',
      })
    );
    await expect(
      enrollment.sendReply({
        conversationId: 'conversation',
        publicationId: 'reply',
        fullText: 'Done.',
      })
    ).resolves.toBeUndefined();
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
    const enrollment = relayEnrollmentFor(db)!;
    const target = draft();
    new PairingRequestRepository(db.getDatabase()).cancelRequest(target.requestId, Date.now());
    expect(await enrollment.issue(target)).toBeUndefined();
  });

  it('allows a replacement phone invitation at the previous ticket expiry', async () => {
    observeRelay();
    const { db, draft } = await createStore();
    const enrollment = relayEnrollmentFor(db)!;
    const now = Date.now();
    const target = draft(now - 1000);
    const first = (await enrollment.issue(target))!;
    const replacement = (await enrollment.issue(draft(now)))!;
    const peer = {
      host: new URL(first.core_url).host,
      peerId: 'ab'.repeat(32),
      peerKey: 'cd'.repeat(32),
      record: 'ef'.repeat(224),
      peerCertificate: '0a',
      pairSecret: '0b',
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
        device_id: null,
        pair_secret: peer.pairSecret,
        peer_certificate: peer.peerCertificate,
        peer_id: peer.peerId,
        peer_key: peer.peerKey,
        psk: null,
        record: peer.record,
      },
    ]);
  });
});
