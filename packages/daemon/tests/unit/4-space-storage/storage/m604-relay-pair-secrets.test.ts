import { expect, test } from 'bun:test';
import { runMigration604 } from '../../../../src/storage/schema/m604-relay-pair-secrets';
import { Database } from '../../../../src/storage/sqlite-compat';

test('runMigration604 keeps v0 pairs without inventing v1 data and extends the live view', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE relay_qr_joins (credential_id TEXT PRIMARY KEY, peer_id TEXT) STRICT;
      CREATE VIEW relay_live_qr_joins AS SELECT j.*, 1 AS expires_at FROM relay_qr_joins j;
      INSERT INTO relay_qr_joins VALUES ('legacy', 'phone')`);
    runMigration604(db);
    expect(db.prepare('SELECT * FROM relay_live_qr_joins').all()).toEqual([
      {
        credential_id: 'legacy',
        peer_id: 'phone',
        record: null,
        peer_certificate: null,
        pair_secret: null,
        expires_at: 1,
      },
    ]);
  } finally {
    db.close();
  }
});
