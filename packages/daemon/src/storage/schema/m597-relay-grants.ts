import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

const schema = `
  ALTER TABLE paired_devices ADD COLUMN relay_credential_id TEXT
    REFERENCES relay_qr_joins(credential_id) ON DELETE SET NULL;
  CREATE UNIQUE INDEX paired_devices_relay_credential ON paired_devices(relay_credential_id)
    WHERE relay_credential_id IS NOT NULL;
  ALTER TABLE pairing_codes ADD COLUMN device_id TEXT REFERENCES paired_devices(id) ON DELETE SET NULL;

  CREATE TABLE relay_revocations (
    relay_host TEXT NOT NULL,
    peer_id TEXT NOT NULL,
    PRIMARY KEY (relay_host, peer_id)
  ) STRICT;

  CREATE TRIGGER paired_device_retires_relay AFTER UPDATE OF revoked_at ON paired_devices
  WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND OLD.relay_credential_id IS NOT NULL
  BEGIN
    INSERT OR IGNORE INTO relay_revocations (relay_host, peer_id)
      SELECT relay_host, peer_id FROM relay_qr_joins
      WHERE credential_id = OLD.relay_credential_id AND peer_id IS NOT NULL;
    DELETE FROM relay_qr_joins WHERE credential_id = OLD.relay_credential_id;
  END;

  CREATE TRIGGER cancelled_ticket_retires_relay AFTER UPDATE OF cancelled_at, denied_at ON pairing_requests
  WHEN NEW.granted_at IS NULL AND (NEW.cancelled_at IS NOT NULL OR NEW.denied_at IS NOT NULL)
  BEGIN
    DELETE FROM relay_qr_joins WHERE request_id = NEW.id;
  END;

  CREATE TRIGGER address_ticket_retires_relay AFTER UPDATE OF device_id ON pairing_requests
  WHEN OLD.device_id IS NULL AND NEW.device_id IS NOT NULL AND
    (SELECT relay_credential_id FROM paired_devices WHERE id = NEW.device_id) IS NULL
  BEGIN
    DELETE FROM relay_qr_joins WHERE request_id = NEW.id;
  END;

  CREATE TRIGGER invalid_code_retires_relay AFTER UPDATE OF expires_at, voided_at, denied_at ON pairing_codes
  WHEN NEW.used_at IS NULL AND
    (NEW.expires_at < OLD.expires_at OR NEW.voided_at IS NOT NULL OR NEW.denied_at IS NOT NULL)
  BEGIN
    DELETE FROM relay_qr_joins WHERE code_id = NEW.id;
  END;

  CREATE TRIGGER address_code_retires_relay AFTER UPDATE OF device_id ON pairing_codes
  WHEN OLD.device_id IS NULL AND NEW.device_id IS NOT NULL AND
    (SELECT relay_credential_id FROM paired_devices WHERE id = NEW.device_id) IS NULL
  BEGIN
    DELETE FROM relay_qr_joins WHERE code_id = NEW.id;
  END;
`;

export const runMigration597 = (superpipe({})('database.migrate.relay-grants') as PipelineAPI)
  .input('db')
  .pipe((db: Database) => db.exec(schema), 'db', 'done')
  .end('done') as (db: Database) => void;
