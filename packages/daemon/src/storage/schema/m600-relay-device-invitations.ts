import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

const rebuild = `
  DROP VIEW relay_live_qr_joins;
  CREATE TABLE relay_qr_joins_new (
    credential_id TEXT PRIMARY KEY,
    relay_host TEXT NOT NULL,
    request_id TEXT UNIQUE REFERENCES pairing_requests(id) ON DELETE CASCADE,
    code_id TEXT UNIQUE REFERENCES pairing_codes(id) ON DELETE CASCADE,
    psk TEXT,
    peer_id TEXT UNIQUE,
    peer_key TEXT,
    signature TEXT,
    device_id TEXT REFERENCES paired_devices(id) ON DELETE CASCADE,
    device_expires_at INTEGER,
    CHECK ((request_id IS NOT NULL) + (code_id IS NOT NULL) + (device_id IS NOT NULL) = 1),
    CHECK ((device_id IS NULL) = (device_expires_at IS NULL))
  ) STRICT;
  INSERT INTO relay_qr_joins_new
    (credential_id, relay_host, request_id, code_id, psk, peer_id, peer_key, signature)
    SELECT credential_id, relay_host, request_id, code_id, psk, peer_id, peer_key, signature
    FROM relay_qr_joins;
  DROP TABLE relay_qr_joins;
  ALTER TABLE relay_qr_joins_new RENAME TO relay_qr_joins;
  CREATE UNIQUE INDEX relay_device_unused_invitation ON relay_qr_joins(device_id)
    WHERE device_id IS NOT NULL AND psk IS NOT NULL;
  CREATE VIEW relay_live_qr_joins AS
    SELECT j.*, COALESCE(r.expires_at, c.expires_at, j.device_expires_at) AS expires_at
    FROM relay_qr_joins j
    LEFT JOIN pairing_requests r ON r.id = j.request_id AND r.browser_join = 0
      AND r.granted_at IS NULL AND r.cancelled_at IS NULL AND r.denied_at IS NULL
    LEFT JOIN pairing_codes c ON c.id = j.code_id AND c.kind = 'human' AND c.two_way = 1
      AND c.used_at IS NULL AND c.voided_at IS NULL AND c.denied_at IS NULL
    LEFT JOIN paired_devices d ON d.id = j.device_id AND d.kind = 'human' AND d.revoked_at IS NULL
    WHERE r.id IS NOT NULL OR c.id IS NOT NULL OR
      (d.id IS NOT NULL AND (j.psk IS NOT NULL OR d.relay_credential_id = j.credential_id));
  CREATE TRIGGER revoked_device_retires_relay_invitations AFTER UPDATE OF revoked_at ON paired_devices
    WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
    BEGIN
      DELETE FROM relay_qr_joins WHERE device_id = NEW.id AND psk IS NOT NULL;
    END;
`;

function migrate(db: Database) {
  if (
    db.prepare("SELECT 1 FROM pragma_table_info('relay_qr_joins') WHERE name = 'device_id'").get()
  )
    return;
  const { foreign_keys } = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.transaction(() => {
      const triggers = db
        .prepare(
          "SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND instr(sql, 'relay_qr_joins') > 0"
        )
        .all() as { name: string; sql: string }[];
      for (const { name } of triggers) db.exec(`DROP TRIGGER "${name.replaceAll('"', '""')}"`);
      db.exec(rebuild);
      for (const { sql } of triggers) db.exec(sql);
    })();
  } finally {
    db.exec(foreign_keys ? 'PRAGMA foreign_keys = ON' : 'PRAGMA foreign_keys = OFF');
  }
}

export const runMigration600 = (
  superpipe({})('database.migrate.relay-device-invitations') as PipelineAPI
)
  .input('db')
  .pipe(migrate, 'db', 'done')
  .end('done') as (db: Database) => void;
