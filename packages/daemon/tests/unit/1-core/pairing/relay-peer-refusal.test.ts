import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createPairWaits } from '../../../../src/lib/pairing/pair-waits';
import { createPairRoute } from '../../../../src/lib/pairing/pair-route';
import { createPairingLimiter } from '../../../../src/lib/pairing/pairing-limiter';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway';
import { DevicePairingRepository } from '../../../../src/storage/repositories/device-pairing-repository';
import { PairingRequestRepository } from '../../../../src/storage/repositories/pairing-request-repository';
import {
  readRelayPin,
  type RelayQrPeer,
} from '../../../../src/storage/repositories/relay-qr-repository';
import { createTables, runMigrations } from '../../../../src/storage/schema';
import { Database } from '../../../../src/storage/sqlite-compat';

describe('relay peer refusal reasons', () => {
  let writer: Database;
  let main: Database;
  let gateway: DbGateway;
  let devices: DevicePairingRepository;
  let requests: PairingRequestRepository;
  const now = 1_000_000;
  const host = 'relay.example';
  const peer = (credential: string, peerId = 'ab'.repeat(32)): RelayQrPeer => ({
    host,
    credential,
    peerId,
  });

  beforeEach(() => {
    main = new Database(':memory:');
    writer = new Database(':memory:');
    runMigrations(writer, () => {});
    createTables(writer);
    gateway = new DbGateway(':memory:', writer);
    bindGateway(main, gateway);
    devices = new DevicePairingRepository(writer);
    requests = new PairingRequestRepository(writer);
  });

  afterEach(async () => {
    await gateway.close();
    main.close();
    writer.close();
  });

  function pinRequest(requestId: string) {
    const credential = 'c1'.repeat(32);
    writer
      .prepare(`INSERT INTO relay_qr_joins
        (credential_id, relay_host, request_id, peer_id, peer_key, signature)
        VALUES (?, ?, ?, ?, ?, ?)`)
      .run(credential, host, requestId, peer(credential).peerId, 'cd'.repeat(32), 'ef'.repeat(64));
    return peer(credential);
  }

  function pinCode(codeId: string) {
    const credential = 'c2'.repeat(32);
    const who = peer(credential, 'ba'.repeat(32));
    writer
      .prepare(`INSERT INTO relay_qr_joins
        (credential_id, relay_host, code_id, peer_id, peer_key, signature)
        VALUES (?, ?, ?, ?, ?, ?)`)
      .run(credential, host, codeId, who.peerId, 'cd'.repeat(32), 'ef'.repeat(64));
    return who;
  }

  const complete = (requestId: string, at: number, who: RelayQrPeer) =>
    requests.completeRequest(requestId, 'k'.repeat(43), 's'.repeat(86), at, who);

  test('a denied request is reported to its own peer', () => {
    const { requestId } = requests.createRequest(now);
    const who = pinRequest(requestId);
    expect(requests.denyRequest(requestId, now + 1)).toBe(true);
    expect(requests.requestStatus(requestId, now + 2, who)?.state).toBe('denied');
    expect(complete(requestId, now + 2, who)).toEqual({ ok: false, reason: 'denied' });
  });

  test('an expired request is reported to its own peer', () => {
    const { requestId, expiresAt } = requests.createRequest(now);
    const who = pinRequest(requestId);
    expect(requests.requestStatus(requestId, expiresAt, who)?.state).toBe('expired');
    expect(complete(requestId, expiresAt, who)).toEqual({ ok: false, reason: 'expired' });
  });

  test('another peer learns nothing about a denied request', () => {
    const { requestId } = requests.createRequest(now);
    pinRequest(requestId);
    requests.denyRequest(requestId, now + 1);
    const other = { ...peer('c3'.repeat(32)), peerId: 'cd'.repeat(32) };
    expect(requests.requestStatus(requestId, now + 2, other)).toBeNull();
    expect(complete(requestId, now + 2, other)).toEqual({ ok: false, reason: 'not_found' });
  });

  test('a cancelled request stays hidden from its peer', () => {
    const { requestId } = requests.createRequest(now);
    const who = pinRequest(requestId);
    requests.cancelRequest(requestId, now + 1);
    expect(requests.requestStatus(requestId, now + 2, who)).toBeNull();
  });

  const redeem = async (code: string, who: RelayQrPeer, at = now + 2) => {
    const route = createPairRoute({
      waits: createPairWaits(),
      repo: new DevicePairingRepository(main),
      limiter: createPairingLimiter(),
      now: () => at,
    });
    const response = await route(
      new Request('http://localhost/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, name: 'Synthetic phone', requestId: 'r'.repeat(32) }),
      }),
      who
    );
    return { status: response.status, body: await response.json() };
  };

  test('a denied code is reported to its own peer', async () => {
    const code = devices.createCode('human', null, false, now, true);
    const who = pinCode(code.id);
    expect(devices.deny(code.id, now + 1)).toBe(true);
    expect(await redeem(code.code, who)).toEqual({ status: 401, body: { error: 'code_denied' } });
  });

  test('an expired code is reported to its own peer', async () => {
    const code = devices.createCode('human', null, false, now, true);
    const who = pinCode(code.id);
    expect(await redeem(code.code, who, code.expiresAt)).toEqual({
      status: 401,
      body: { error: 'code_expired' },
    });
  });

  test('another peer gets no reason for a denied code', async () => {
    const code = devices.createCode('human', null, false, now, true);
    pinCode(code.id);
    devices.deny(code.id, now + 1);
    const other = { ...peer('c3'.repeat(32)), peerId: 'cd'.repeat(32) };
    expect(await redeem(code.code, other)).toEqual({
      status: 401,
      body: { error: 'invalid_code' },
    });
  });

  test('the tunnel keeps admitting a peer whose target was denied or expired', async () => {
    const request = requests.createRequest(now);
    const code = devices.createCode('human', null, false, now, true);
    const ticketPeer = pinRequest(request.requestId);
    const codePeer = pinCode(code.id);
    const pin = (who: RelayQrPeer, at: number) =>
      gateway.run(readRelayPin, { host, peerId: who.peerId, now: at });
    expect((await pin(ticketPeer, now + 1))?.target).toBe('ticket');
    expect((await pin(codePeer, now + 1))?.target).toBe('code');
    requests.denyRequest(request.requestId, now + 2);
    devices.deny(code.id, now + 2);
    expect((await pin(ticketPeer, now + 3))?.target).toBe('ticket');
    expect((await pin(codePeer, now + 3))?.target).toBe('code');
  });

  test('a cancelled request or voided code is no longer admitted', async () => {
    const request = requests.createRequest(now);
    const code = devices.createCode('human', null, false, now, true);
    const ticketPeer = pinRequest(request.requestId);
    const codePeer = pinCode(code.id);
    requests.cancelRequest(request.requestId, now + 1);
    writer
      .prepare('UPDATE pairing_codes SET expires_at = ?, voided_at = ? WHERE id = ?')
      .run(now + 1, now + 1, code.id);
    for (const who of [ticketPeer, codePeer])
      expect(
        await gateway.run(readRelayPin, { host, peerId: who.peerId, now: now + 2 })
      ).toBeNull();
  });
});
