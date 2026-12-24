import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

const schema = `
  DROP TRIGGER IF EXISTS cancelled_ticket_retires_relay;
  DROP TRIGGER IF EXISTS invalid_code_retires_relay;
  CREATE TRIGGER invalid_code_retires_relay AFTER UPDATE OF expires_at ON pairing_codes
  WHEN NEW.used_at IS NULL AND NEW.denied_at IS NULL AND NEW.voided_at IS NULL
    AND NEW.expires_at < OLD.expires_at
  BEGIN
    DELETE FROM relay_qr_joins WHERE code_id = NEW.id;
  END;
`;

export const runMigration607 = (
  superpipe({})('database.migrate.relay-retire-ended-targets') as PipelineAPI
)
  .input('db')
  .pipe((db: Database) => db.exec(schema), 'db', 'done')
  .end('done') as (db: Database) => void;
