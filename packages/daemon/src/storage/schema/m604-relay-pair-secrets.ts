import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

const schema = `
  ALTER TABLE relay_qr_joins ADD COLUMN record TEXT;
  ALTER TABLE relay_qr_joins ADD COLUMN peer_certificate TEXT;
  ALTER TABLE relay_qr_joins ADD COLUMN pair_secret TEXT;
  DROP VIEW relay_live_qr_joins;
  CREATE VIEW relay_live_qr_joins AS
    SELECT j.*, COALESCE(r.expires_at, c.expires_at, j.device_expires_at) AS expires_at
    FROM relay_qr_joins j
    LEFT JOIN pairing_requests r ON r.id = j.request_id AND r.browser_join = 0
      AND r.granted_at IS NULL AND r.cancelled_at IS NULL AND r.denied_at IS NULL
    LEFT JOIN pairing_codes c ON c.id = j.code_id AND c.kind = 'human' AND c.two_way = 1
      AND c.used_at IS NULL AND c.voided_at IS NULL AND c.denied_at IS NULL
    LEFT JOIN paired_devices d ON d.id = j.device_id AND d.kind = 'human' AND d.revoked_at IS NULL
    WHERE r.id IS NOT NULL OR c.id IS NOT NULL OR (d.id IS NOT NULL AND
      (j.psk IS NOT NULL OR j.record IS NOT NULL OR d.relay_credential_id = j.credential_id));
  DROP TRIGGER revoked_device_retires_relay_invitations;
  CREATE TRIGGER revoked_device_retires_relay_invitations AFTER UPDATE OF revoked_at ON paired_devices
    WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO relay_revocations (relay_host, peer_id)
        SELECT relay_host, peer_id FROM relay_qr_joins
        WHERE device_id = NEW.id AND peer_id IS NOT NULL;
      DELETE FROM relay_qr_joins WHERE device_id = NEW.id;
    END;
`;

export const runMigration604 = (superpipe({})('database.migrate.relay-pair-secrets') as PipelineAPI)
  .input('db')
  .pipe((db: Database) => db.exec(schema), 'db', 'done')
  .end('done') as (db: Database) => void;
