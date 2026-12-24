import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createPair2Route } from '../../../packages/daemon/src/lib/pairing/pair2-route.ts';
import { createPairRoute } from '../../../packages/daemon/src/lib/pairing/pair-route.ts';
import { createPairWaits } from '../../../packages/daemon/src/lib/pairing/pair-waits.ts';
import { createPairingLimiter } from '../../../packages/daemon/src/lib/pairing/pairing-limiter.ts';
import { bindGateway, DbGateway } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { DevicePairingRepository } from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';
import { PairingRequestRepository } from '../../../packages/daemon/src/storage/repositories/pairing-request-repository.ts';
import { readRelayPin } from '../../../packages/daemon/src/storage/repositories/relay-qr-repository.ts';
import { createTables, runMigrations } from '../../../packages/daemon/src/storage/schema/index.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

assert.equal(process.env.NODE_ENV, 'test');
const run = resolve(process.argv.at(-1)!);
mkdirSync(join(run, 'data'), { recursive: true });
const path = join(run, 'data/relay-refusal.db');
const db = new Database(path);
runMigrations(db, () => {});
createTables(db);
db.exec(`DELETE FROM migration_markers WHERE key IN ('migration_602', 'migration_607');
  DROP TRIGGER IF EXISTS cancelled_ticket_retires_relay;
  CREATE TRIGGER cancelled_ticket_retires_relay AFTER UPDATE OF cancelled_at, denied_at ON pairing_requests
    WHEN NEW.granted_at IS NULL AND (NEW.cancelled_at IS NOT NULL OR NEW.denied_at IS NOT NULL)
    BEGIN DELETE FROM relay_qr_joins WHERE request_id = NEW.id; END;
  DROP TRIGGER invalid_code_retires_relay;
  CREATE TRIGGER invalid_code_retires_relay AFTER UPDATE OF expires_at, voided_at, denied_at ON pairing_codes
    WHEN NEW.used_at IS NULL AND (NEW.expires_at < OLD.expires_at OR NEW.voided_at IS NOT NULL OR NEW.denied_at IS NOT NULL)
    BEGIN DELETE FROM relay_qr_joins WHERE code_id = NEW.id; END;`);
runMigrations(db, () => {});

const main = new Database(':memory:');
const gateway = new DbGateway(':memory:', db);
bindGateway(main, gateway);
const now = 1_000_000;
let clock = now;
const devices = new DevicePairingRepository(db);
const requests = new PairingRequestRepository(db);
const limiter = createPairingLimiter();
const v1 = createPairRoute({ waits: createPairWaits(), repo: new DevicePairingRepository(main), limiter, now: () => clock });
const v2 = createPair2Route({ db: gateway, limiter, now: () => clock, authenticate: async () => null });
const host = 'relay.example';
const pin = (column: 'request_id' | 'code_id', id: string, tag: string, peerId: string) => {
  const credential = tag.repeat(32);
  db.prepare(`INSERT INTO relay_qr_joins (credential_id, relay_host, ${column}, peer_id, peer_key, signature) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(credential, host, id, peerId, 'cd'.repeat(32), 'ef'.repeat(64));
  return { host, credential, peerId };
};
type Peer = ReturnType<typeof pin>;
const request = (url: string, body: unknown) =>
  new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const complete2 = (body: unknown, peer: Peer) => v2(request('http://localhost/pair2/complete', body), null, peer);
const redeem = (body: unknown, peer: Peer) => v1(request('http://localhost/pair', body), peer);
const out: Record<string, unknown> = {};

const ticket = requests.createRequest(now);
const ticketPeer = pin('request_id', ticket.requestId, 'c1', 'ab'.repeat(32));
requests.denyRequest(ticket.requestId, now + 1);
clock = now + 2;
const status = await v2(new Request(`http://localhost/pair2/status?requestId=${ticket.requestId}`), null, ticketPeer);
out.deniedStatus = [status.status, await status.json()];
const complete = await complete2({ requestId: ticket.requestId, phoneKey: 'k'.repeat(43), signature: 's'.repeat(86), attempt: 0 }, ticketPeer);
out.deniedComplete = [complete.status, await complete.json()];
out.deniedPin = (await gateway.run(readRelayPin, { host, peerId: ticketPeer.peerId, now: clock }))?.target;

const code = devices.createCode('human', null, false, now, true);
const codePeer = pin('code_id', code.id, 'c2', 'ba'.repeat(32));
const redeemBody = { code: code.code, name: 'Synthetic phone', requestId: 'r'.repeat(32) };
clock = code.expiresAt;
const expired = await redeem(redeemBody, codePeer);
out.expiredCode = [expired.status, await expired.json()];
const other = pin('code_id', devices.createCode('human', null, false, now, true).id, 'c3', 'cd'.repeat(32));
const stranger = await redeem(redeemBody, other);
out.otherPeer = [stranger.status, await stranger.json()];

const second = devices.createCode('human', null, false, now, true);
const deniedPeer = pin('code_id', second.id, 'c4', 'ee'.repeat(32));
devices.deny(second.id, now + 1);
clock = now + 2;
const denied = await redeem({ ...redeemBody, code: second.code }, deniedPeer);
out.deniedCode = [denied.status, await denied.json()];

console.log(JSON.stringify(out, null, 2));
assert.deepEqual(out.deniedStatus, [200, { state: 'denied', expiresAt: now + 1, phoneKey: null, name: null }]);
assert.deepEqual(out.deniedComplete, [403, { error: 'denied' }]);
assert.equal(out.deniedPin, 'ticket');
assert.deepEqual(out.expiredCode, [401, { error: 'code_expired' }]);
assert.deepEqual(out.otherPeer, [401, { error: 'invalid_code' }]);
assert.deepEqual(out.deniedCode, [401, { error: 'code_denied' }]);
await gateway.close();
console.log('relay refusal reasons verified');
