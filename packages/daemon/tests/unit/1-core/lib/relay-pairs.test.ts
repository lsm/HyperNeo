import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { subscribeToStructuredLogs } from '@hyperneo/shared/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { announceDeviceRevoked } from '../../../../src/lib/pairing/upgrade-auth.ts';
import { startRelayPairs } from '../../../../src/lib/relay/relay-pairs.ts';
import { encodeTunnelMessage } from '../../../../src/lib/relay/tunnel-frames.ts';
import { Database } from '../../../../src/storage/database.ts';
import { createReactiveDatabase } from '../../../../src/storage/reactive-database.ts';
import { DevicePairingRepository } from '../../../../src/storage/repositories/device-pairing-repository.ts';
import { PairingRequestRepository } from '../../../../src/storage/repositories/pairing-request-repository.ts';
import {
  readLiveRelayQr,
  recordRelayQr,
} from '../../../../src/storage/repositories/relay-qr-repository.ts';

type Pair = {
  record: Buffer;
  peerCertificate: Buffer;
  peerKey: Buffer;
  pairSecret: Buffer;
};
type Inviting = {
  closed: boolean;
  onPaired(pair: Pair): Promise<void>;
  onFailed(code: string): void;
};
type Session = Pair & {
  peer: Buffer;
  closed: boolean;
  sent: { frame: Buffer; acknowledge(): void }[];
  onData(chunk: Uint8Array): void;
  onRestart(): void;
  savePeerCertificate(certificate: Uint8Array): void;
};

const relay = vi.hoisted(() => ({
  invitations: [] as unknown[],
  sessions: [] as unknown[],
  reports: [] as string[],
  notices: [] as object[],
  revoke: vi.fn(),
  resumePairReports: vi.fn(),
}));
const invitations = relay.invitations as Inviting[];
const sessions = relay.sessions as Session[];

vi.mock('hyperneo-relay', () => ({
  recoverLists: async () => {},
  RelayListStore: class {},
  RelayCoreClient: class {
    renewCertificate = () => async () => ({
      status: 201,
      body: Buffer.from('{"certificate":"01"}'),
    });
    resumePairReports = relay.resumePairReports;
    revoke = (peer: Buffer) => () => relay.revoke(peer.toString('hex'));
    reportPair = async (record: Buffer) => void relay.reports.push(record.toString('hex'));
  },
  RelayRoutes: class {
    renew() {}
    close() {}
  },
  invitePeer: (options: object) => {
    const inviting = Object.assign(options, {
      closed: false,
      receive: () => false,
      close: () => void (inviting.closed = true),
    });
    relay.invitations.push(inviting);
    return inviting;
  },
  RelaySession: class {
    closed = false;
    sent: unknown[] = [];
    onRestart = () => {};
    constructor(_routes: unknown, options: object) {
      Object.assign(this, options);
      relay.sessions.push(this);
    }
    send(frame: Buffer) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.sent.push({ frame, acknowledge: resolve });
      return promise;
    }
    notify(_core: unknown, notice: object) {
      return async () => void relay.notices.push(notice);
    }
    close() {
      this.closed = true;
      this.onRestart();
    }
  },
}));

const host = 'relay.example';
const now = () => Date.now();

describe('startRelayPairs', () => {
  let database: Database;
  let requests: PairingRequestRepository;
  const running: { stop(): void }[] = [];
  const hub = { open: vi.fn(), close: vi.fn(), message: vi.fn() };

  beforeEach(async () => {
    invitations.length = sessions.length = relay.reports.length = relay.notices.length = 0;
    relay.revoke.mockReset().mockResolvedValue({ status: 200, body: Buffer.alloc(0) });
    relay.resumePairReports.mockReset().mockResolvedValue(undefined);
    for (const call of Object.values(hub)) call.mockReset();
    database = new Database(':memory:');
    await database.initialize(createReactiveDatabase(database));
    requests = new PairingRequestRepository(database.getDatabase());
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const pairs of running.splice(0)) pairs.stop();
    await database.close();
  });

  const options = (): Parameters<typeof startRelayPairs<string>>[0] => ({
    db: database.gateway,
    directory: tmpdir(),
    coreUrl: new URL(`https://${host}`),
    signingKey: generateKeyPairSync('ed25519').privateKey,
    staticSeed: randomBytes(32),
    handlers: {
      authenticate: async (credential) =>
        credential === 'good' ? { value: credential } : { reason: 'refused' },
      handlers: hub,
      http: async () => undefined,
    },
  });

  async function connected(pairs: ReturnType<typeof startRelayPairs<string>>) {
    running.push(pairs);
    await vi.waitFor(() => expect(pairs.status().state).toBe('connected'));
    return pairs;
  }

  const live = async () => database.gateway.run(readLiveRelayQr, { host, now: now() });

  async function draft() {
    const { requestId } = requests.createRequest(now());
    const invitation = {
      credential: randomBytes(32).toString('hex'),
      psk: randomBytes(32).toString('hex'),
    };
    await database.gateway.run(recordRelayQr, {
      host,
      now: now(),
      target: { requestId },
      ...invitation,
    });
    return { requestId, ...invitation };
  }

  const redeem = (credential: string): Pair => ({
    record: Buffer.concat([Buffer.from(credential, 'hex'), randomBytes(192)]),
    peerCertificate: randomBytes(16),
    peerKey: randomBytes(32),
    pairSecret: randomBytes(32),
  });

  async function pairPhone(pairs: ReturnType<typeof startRelayPairs>) {
    const invitation = await draft();
    pairs.invite(invitation);
    const pair = redeem(invitation.credential);
    const index = sessions.length;
    await invitations.at(-1)!.onPaired(pair);
    await vi.waitFor(() => expect(sessions).toHaveLength(index + 1));
    return { ...invitation, pair, session: sessions[index] };
  }

  const say = (session: Session, type: 2 | 3, body: string) =>
    session.onData(encodeTunnelMessage(type, body));

  it('saves the pair before it reports success and only then opens the session', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const { credential, pair, session } = await pairPhone(pairs);
    expect(await live()).toEqual([
      expect.objectContaining({
        credential_id: credential,
        psk: null,
        record: pair.record.toString('hex'),
        peer_certificate: pair.peerCertificate.toString('hex'),
        pair_secret: pair.pairSecret.toString('hex'),
      }),
    ]);
    expect(session.record).toEqual(pair.record);
    expect(relay.reports).toEqual([pair.record.toString('hex')]);
    expect(invitations[0].closed).toBe(false);
    session.onRestart();
    expect(invitations[0].closed).toBe(true);
  });

  it('accepts the same pair again when the first reply was lost', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const invitation = await draft();
    pairs.invite(invitation);
    const pair = redeem(invitation.credential);
    await invitations[0].onPaired(pair);
    await expect(invitations[0].onPaired(pair)).resolves.toBeUndefined();
  });

  it('refuses a pair whose request was cancelled', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const invitation = await draft();
    pairs.invite(invitation);
    requests.cancelRequest(invitation.requestId, now());
    await expect(invitations[0].onPaired(redeem(invitation.credential))).rejects.toThrow();
    expect(invitations[0].closed).toBe(true);
    expect(sessions).toEqual([]);
  });

  async function scannedCode() {
    const devices = new DevicePairingRepository(database.getDatabase());
    const { id } = devices.createCode('human', null, false, now(), true);
    const invitation = {
      credential: randomBytes(32).toString('hex'),
      psk: randomBytes(32).toString('hex'),
    };
    const target = { codeId: id };
    await database.gateway.run(recordRelayQr, { host, now: now(), target, ...invitation });
    return { ...invitation, devices, codeId: id };
  }

  it.each([
    [
      'denied request',
      async () => {
        const invitation = await draft();
        return { invitation, end: () => requests.denyRequest(invitation.requestId, now()) };
      },
    ],
    [
      'denied code',
      async () => {
        const invitation = await scannedCode();
        const { devices, codeId } = invitation;
        return { invitation, end: () => devices.deny(codeId, now()) };
      },
    ],
  ])(
    'keeps the Relay link of a %s for a minute, then revokes and removes it',
    async (_, arrange) => {
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
      const pairs = await connected(startRelayPairs(options()));
      const { invitation, end } = await arrange();
      const pair = await savedPair(pairs, invitation);
      end();
      announceDeviceRevoked('another-device');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(relay.revoke).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(120_000);
      await revokedAndRemoved(pair);
      expect(sessions[0].closed).toBe(true);
    }
  );

  async function savedPair(
    pairs: ReturnType<typeof startRelayPairs>,
    invitation: { credential: string; psk: string }
  ) {
    pairs.invite(invitation);
    const pair = redeem(invitation.credential);
    await invitations[0].onPaired(pair);
    await vi.waitFor(() => expect(sessions).toHaveLength(1));
    return pair;
  }

  const count = (table: string) =>
    database.getDatabase().prepare(`SELECT count(*) AS n FROM ${table}`).get();

  async function revokedAndRemoved(pair: Pair) {
    const peerId = pair.record.subarray(64, 96).toString('hex');
    await vi.waitFor(() => expect(relay.revoke).toHaveBeenCalledExactlyOnceWith(peerId));
    await vi.waitFor(() => expect(count('relay_revocations')).toEqual({ n: 0 }));
    expect(count('relay_qr_joins')).toEqual({ n: 0 });
  }

  it('revokes a cancelled pair without waiting, even after a retried or expired pairing', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const invitation = await draft();
    const pair = await savedPair(pairs, invitation);
    requests.cancelRequest(invitation.requestId, now());
    await expect(invitations[0].onPaired(pair)).rejects.toThrow();
    invitations[0].onFailed('expired');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(count('relay_qr_joins')).toEqual({ n: 1 });
    announceDeviceRevoked('another-device');
    await revokedAndRemoved(pair);
  });

  it('deletes the saved pair when pairing expires during the save', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const invitation = await draft();
    pairs.invite(invitation);
    await invitations[0].onPaired(redeem(invitation.credential));
    invitations[0].onFailed('expired');
    await vi.waitFor(async () => expect(await live()).toEqual([]));
    expect(sessions).toEqual([]);
    expect(relay.reports).toEqual([]);
  });

  function approveDevice() {
    const db = database.getDatabase();
    db.exec(`INSERT INTO paired_devices (id, name, kind, secret_hash, created_at)
      VALUES ('phone', 'Phone', 'human', 'hash', 1)`);
    const device = db.prepare(
      "SELECT relay_credential_id AS id FROM paired_devices WHERE id = 'phone'"
    );
    const revoked = db.prepare('SELECT peer_id AS id FROM relay_revocations');
    const list = (statement: typeof device) =>
      (statement.all() as { id: string }[]).map((row) => row.id);
    return { linked: () => list(device)[0], revoked: () => list(revoked) };
  }

  async function replacePair(pairs: ReturnType<typeof startRelayPairs>) {
    const invitation = {
      credential: randomBytes(32).toString('hex'),
      psk: randomBytes(32).toString('hex'),
    };
    const target = { deviceId: 'phone' };
    await database.gateway.run(recordRelayQr, { host, now: now(), target, ...invitation });
    pairs.invite(invitation);
    const pair = redeem(invitation.credential);
    await invitations.at(-1)!.onPaired(pair);
    return { ...invitation, peerId: pair.record.subarray(64, 96).toString('hex') };
  }

  async function linkedDevice(pairs: ReturnType<typeof startRelayPairs>) {
    const device = approveDevice();
    const first = await replacePair(pairs);
    await vi.waitFor(() => expect(sessions).toHaveLength(1));
    sessions[0].onRestart();
    await vi.waitFor(() => expect(device.linked()).toBe(first.credential));
    return { ...device, first };
  }

  const credentials = async () => (await live()).map((join) => join.credential_id);

  it('keeps the previous pair of a device when its new pair expires during the save', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const { linked, revoked, first } = await linkedDevice(pairs);
    await replacePair(pairs);
    invitations[1].onFailed('expired');
    await vi.waitFor(async () => expect(await credentials()).toEqual([first.credential]));
    expect(linked()).toBe(first.credential);
    expect(revoked()).toEqual([]);
    expect(sessions).toHaveLength(1);
  });

  it('replaces the previous pair once the phone connects with the new one', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const { linked, revoked, first } = await linkedDevice(pairs);
    const second = await replacePair(pairs);
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    expect(linked()).toBe(first.credential);
    expect((await credentials()).toSorted()).toEqual(
      [first.credential, second.credential].toSorted()
    );
    sessions[1].onRestart();
    say(sessions[1], 2, '"good"');
    await vi.waitFor(() => expect(hub.open).toHaveBeenCalledTimes(1));
    expect(linked()).toBe(second.credential);
    expect(await credentials()).toEqual([second.credential]);
    await vi.waitFor(() => expect(relay.revoke).toHaveBeenCalledExactlyOnceWith(first.peerId));
    await vi.waitFor(() => expect(revoked()).toEqual([]));
  });

  it('keeps a new pair whose phone first connects after a restart', async () => {
    const before = await connected(startRelayPairs(options()));
    const { linked, first } = await linkedDevice(before);
    const second = await replacePair(before);
    before.stop();
    database.getDatabase().exec('UPDATE relay_qr_joins SET device_expires_at = 1');
    sessions.length = 0;
    await connected(startRelayPairs(options()));
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    expect(linked()).toBe(first.credential);
    const opened = sessions.find(
      ({ record }) => Buffer.from(record).subarray(0, 32).toString('hex') === second.credential
    );
    opened!.onRestart();
    await vi.waitFor(() => expect(linked()).toBe(second.credential));
  });

  it('retires every pair of a device that is revoked before its new pair connects', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const { revoked, first } = await linkedDevice(pairs);
    const second = await replacePair(pairs);
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    new DevicePairingRepository(database.getDatabase()).revokeDevice('phone', now());
    expect(await credentials()).toEqual([]);
    expect(revoked().toSorted()).toEqual([first.peerId, second.peerId].toSorted());
    sessions[1].onRestart();
    say(sessions[1], 2, '"good"');
    await vi.waitFor(() => expect(sessions[1].closed).toBe(true));
    expect(hub.open).not.toHaveBeenCalled();
  });

  it('opens saved pairs and waiting invitations after a restart', async () => {
    const first = await connected(startRelayPairs(options()));
    const { pair, session } = await pairPhone(first);
    session.savePeerCertificate(Buffer.from('0a0b', 'hex'));
    await vi.waitFor(async () => expect((await live())[0].peer_certificate).toBe('0a0b'));
    const waiting = await draft();
    first.stop();
    expect(session.closed).toBe(true);
    await connected(startRelayPairs(options()));
    expect(sessions).toHaveLength(2);
    expect(sessions[1]).toMatchObject({
      record: pair.record,
      peer: pair.peerKey,
      pairSecret: pair.pairSecret,
      peerCertificate: Buffer.from('0a0b', 'hex'),
    });
    expect(invitations).toHaveLength(2);
    expect(invitations[1]).toMatchObject({ credentialId: Buffer.from(waiting.credential, 'hex') });
  });

  async function signedIn(pairs: ReturnType<typeof startRelayPairs>) {
    const phone = await pairPhone(pairs);
    const opened = hub.open.mock.calls.length;
    say(phone.session, 2, '"good"');
    await vi.waitFor(() => expect(hub.open).toHaveBeenCalledTimes(opened + 1));
    return { ...phone, socket: hub.open.mock.lastCall![0] as { send(body: string): number } };
  }

  it('drops partial messages and the sign-in when the stream restarts', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const { session } = await signedIn(pairs);
    session.onData(encodeTunnelMessage(3, 'half a message').subarray(0, 9));
    const events: { message: string; metadata?: Record<string, unknown> }[] = [];
    const unsubscribe = subscribeToStructuredLogs((event) => {
      if (event.module === 'hyperneo:daemon:relay-pairs') events.push(event);
    });
    session.onRestart();
    unsubscribe();
    expect(events).toContainEqual(
      expect.objectContaining({
        message: 'Relay phone detached',
        metadata: expect.objectContaining({
          reason: 'stream_generation_changed',
          lastAcknowledgmentAgeMs: null,
        }),
      })
    );
    expect(hub.close).toHaveBeenCalledTimes(1);
    say(session, 2, '"good"');
    await vi.waitFor(() => expect(hub.open).toHaveBeenCalledTimes(2));
    say(session, 3, 'whole');
    await vi.waitFor(() => expect(hub.message).toHaveBeenCalledTimes(1));
    expect(hub.message.mock.lastCall![1]).toBe('whole');
    expect(sessions).toHaveLength(1);
  });

  it('starts a fresh session after the phone breaks the tunnel rules', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const { session } = await signedIn(pairs);
    say(session, 2, '"again"');
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    expect(session.closed).toBe(true);
    expect(hub.close).toHaveBeenCalledTimes(1);
  });

  it('keeps a refused session open until the phone has the refusal', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const { session } = await pairPhone(pairs);
    say(session, 2, '"bad"');
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    expect(session.sent[0].frame.subarray(5).toString()).toBe('{"refused":true}');
    expect(session.closed).toBe(false);
    session.sent[0].acknowledge();
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    expect(session.closed).toBe(true);
  });

  it('does not reopen the session of a pair that was removed', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const { session, requestId } = await signedIn(pairs);
    requests.cancelRequest(requestId, now());
    expect(await live()).toEqual([]);
    say(session, 3, 'after removal');
    await vi.waitFor(() => expect(session.closed).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sessions).toHaveLength(1);
    expect(hub.message).not.toHaveBeenCalled();
  });

  it('closes a session that acknowledges nothing for 30 seconds without blocking others', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const quiet = await signedIn(pairs);
    const other = await signedIn(pairs);
    const events: { message: string; metadata?: Record<string, unknown> }[] = [];
    const unsubscribe = subscribeToStructuredLogs((event) => {
      if (event.module === 'hyperneo:daemon:relay-pairs') events.push(event);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (const { session } of [quiet, other]) session.sent[0].acknowledge();
    await vi.advanceTimersByTimeAsync(0);
    quiet.socket.send('x'.repeat(6 * 1024 * 1024));
    await vi.advanceTimersByTimeAsync(1000);
    const sent = quiet.session.sent.length;
    const bytes = quiet.session.sent.reduce((total, { frame }) => total + frame.length, 0);
    expect(bytes).toBeGreaterThan(4 * 1024 * 1024);
    expect(bytes).toBeLessThan(5 * 1024 * 1024);
    other.socket.send('hello');
    await vi.advanceTimersByTimeAsync(10);
    expect(other.session.sent).toHaveLength(2);
    other.session.sent[1].acknowledge();
    await vi.advanceTimersByTimeAsync(20_000);
    quiet.session.sent[1].acknowledge();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(quiet.session.closed).toBe(false);
    expect(quiet.session.sent.length).toBeGreaterThan(sent);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(quiet.session.closed).toBe(true);
    expect(other.session.closed).toBe(false);
    unsubscribe();
    expect(events).toContainEqual(
      expect.objectContaining({
        message: 'Relay phone detached',
        metadata: expect.objectContaining({
          reason: 'acknowledgment_timeout',
          lastAcknowledgmentAgeMs: expect.any(Number),
        }),
      })
    );
  });

  it('keeps only the 8 newest invitations waiting', async () => {
    const pairs = await connected(startRelayPairs(options()));
    await pairPhone(pairs);
    for (let count = 0; count < 10; count++) pairs.invite(await draft());
    expect(invitations.map(({ closed }) => closed)).toEqual([
      false,
      true,
      true,
      ...Array<boolean>(8).fill(false),
    ]);
  });

  it('sends a notice only through the session of its own phone', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const { credential } = await pairPhone(pairs);
    await pairPhone(pairs);
    const sealed = Buffer.from('sealed');
    await pairs.notify(credential, sealed);
    expect(relay.notices).toEqual([
      { message: new Uint8Array(), sealed, storeTtl: 3600, wake: true },
    ]);
    expect(pairs.notify('ff'.repeat(32), sealed)).toBeUndefined();
  });

  const refusal = (code: string) => ({
    status: 403,
    body: Buffer.from(JSON.stringify({ code })),
  });
  const revokePhone = () =>
    new DevicePairingRepository(database.getDatabase()).revokeDevice('phone', now());

  it('closes a revoked phone before the relay answers and leaves other phones open', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const { revoked, first } = await linkedDevice(pairs);
    const other = await signedIn(pairs);
    const { promise, resolve } = Promise.withResolvers<object>();
    relay.revoke.mockReturnValue(promise);
    revokePhone();
    announceDeviceRevoked('phone');
    await vi.waitFor(() => expect(relay.revoke).toHaveBeenCalledExactlyOnceWith(first.peerId));
    expect(sessions[0].closed).toBe(true);
    expect(other.session.closed).toBe(false);
    expect(revoked()).toEqual([first.peerId]);
    resolve({ status: 200, body: Buffer.alloc(0) });
    await vi.waitFor(() => expect(revoked()).toEqual([]));
  });

  it('asks the relay again after a failed revocation', async () => {
    const pairs = await connected(startRelayPairs(options()));
    const { revoked } = await linkedDevice(pairs);
    relay.revoke.mockRejectedValueOnce(new Error('offline'));
    revokePhone();
    announceDeviceRevoked('phone');
    await vi.waitFor(() => expect(revoked()).toEqual([]), 7_000);
    expect(relay.revoke).toHaveBeenCalledTimes(2);
  }, 10_000);

  it('reports waiting pairs before it accepts that the relay does not know a phone', async () => {
    database
      .getDatabase()
      .prepare('INSERT INTO relay_revocations (relay_host, peer_id) VALUES (?, ?)')
      .run(host, 'ab'.repeat(32));
    relay.revoke.mockResolvedValue(refusal('pair_not_allowed'));
    await connected(startRelayPairs(options()));
    const left = database.getDatabase().prepare('SELECT peer_id FROM relay_revocations');
    await vi.waitFor(() => expect(left.all()).toEqual([]));
    expect(relay.revoke).toHaveBeenCalledTimes(2);
    expect(relay.resumePairReports.mock.invocationCallOrder.at(-1)).toBeLessThan(
      relay.revoke.mock.invocationCallOrder[1]
    );
  });
});
