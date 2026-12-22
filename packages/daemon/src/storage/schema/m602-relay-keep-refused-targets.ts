import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

const schema = `
  DROP TRIGGER IF EXISTS cancelled_ticket_retires_relay;
  CREATE TRIGGER cancelled_ticket_retires_relay AFTER UPDATE OF cancelled_at ON pairing_requests
  WHEN NEW.granted_at IS NULL AND NEW.cancelled_at IS NOT NULL
  BEGIN
    DELETE FROM relay_qr_joins WHERE request_id = NEW.id;
  END;

  DROP TRIGGER IF EXISTS invalid_code_retires_relay;
  CREATE TRIGGER invalid_code_retires_relay AFTER UPDATE OF expires_at, voided_at ON pairing_codes
  WHEN NEW.used_at IS NULL AND NEW.denied_at IS NULL AND
    (NEW.expires_at < OLD.expires_at OR NEW.voided_at IS NOT NULL)
  BEGIN
    DELETE FROM relay_qr_joins WHERE code_id = NEW.id;
  END;
`;

export const runMigration602 = (
  superpipe({})('database.migrate.relay-keep-refused-targets') as PipelineAPI
)
  .input('db')
  .pipe((db: Database) => db.exec(schema), 'db', 'done')
  .end('done') as (db: Database) => void;
