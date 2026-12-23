import { expect, test } from 'bun:test';
import { runMigration596 } from '../../../../src/storage/schema/m596-relay-qr-joins';
import { runMigration597 } from '../../../../src/storage/schema/m597-relay-grants';
import { runMigration600 } from '../../../../src/storage/schema/m600-relay-device-invitations';
import { runMigration604 } from '../../../../src/storage/schema/m604-relay-pair-secrets';
import { Database } from '../../../../src/storage/sqlite-compat';

test('runMigration604 keeps v0 pairs without inventing v1 data and lists unconfirmed v1 pairs', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE paired_devices (id TEXT PRIMARY KEY, kind TEXT, revoked_at INTEGER);
      CREATE TABLE pairing_requests (id TEXT PRIMARY KEY, browser_join INTEGER, device_id TEXT,
        expires_at INTEGER, granted_at INTEGER, cancelled_at INTEGER, denied_at INTEGER);
      CREATE TABLE pairing_codes (id TEXT PRIMARY KEY, kind TEXT, two_way INTEGER,
        expires_at INTEGER, used_at INTEGER, voided_at INTEGER, denied_at INTEGER)`);
    runMigration596(db);
    runMigration597(db);
    runMigration600(db);
    db.exec(`INSERT INTO paired_devices (id, kind) VALUES ('device', 'human');
      INSERT INTO relay_qr_joins (credential_id, relay_host, peer_id, device_id, device_expires_at)
        VALUES ('legacy', 'relay', 'old-phone', 'device', 7);
      UPDATE paired_devices SET relay_credential_id = 'legacy'`);
    runMigration604(db);
    db.exec(`INSERT INTO relay_qr_joins
      (credential_id, relay_host, peer_id, device_id, device_expires_at, record)
      VALUES ('new', 'relay', 'new-phone', 'device', 9, 'ab')`);
    const live = db.prepare(`SELECT credential_id, record, peer_certificate, pair_secret, expires_at
      FROM relay_live_qr_joins ORDER BY expires_at`);
    expect(live.all()).toEqual([
      {
        credential_id: 'legacy',
        record: null,
        peer_certificate: null,
        pair_secret: null,
        expires_at: 7,
      },
      {
        credential_id: 'new',
        record: 'ab',
        peer_certificate: null,
        pair_secret: null,
        expires_at: 9,
      },
    ]);
    db.exec('UPDATE paired_devices SET revoked_at = 1');
    expect(live.all()).toEqual([]);
    expect(db.prepare('SELECT peer_id FROM relay_revocations ORDER BY peer_id').all()).toEqual([
      { peer_id: 'new-phone' },
      { peer_id: 'old-phone' },
    ]);
  } finally {
    db.close();
  }
});
