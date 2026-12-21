import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

const schema = `
    CREATE TABLE IF NOT EXISTS relay_qr_joins (
      credential_id TEXT PRIMARY KEY,
      relay_host TEXT NOT NULL,
      request_id TEXT UNIQUE REFERENCES pairing_requests(id) ON DELETE CASCADE,
      code_id TEXT UNIQUE REFERENCES pairing_codes(id) ON DELETE CASCADE,
      psk TEXT,
      peer_id TEXT UNIQUE,
      peer_key TEXT,
      signature TEXT,
      CHECK ((request_id IS NULL) <> (code_id IS NULL))
    ) STRICT;
    CREATE VIEW IF NOT EXISTS relay_live_qr_joins AS
      SELECT j.*, COALESCE(r.expires_at, c.expires_at) AS expires_at
      FROM relay_qr_joins j
      LEFT JOIN pairing_requests r ON r.id = j.request_id AND r.browser_join = 0
        AND r.granted_at IS NULL AND r.cancelled_at IS NULL AND r.denied_at IS NULL
      LEFT JOIN pairing_codes c ON c.id = j.code_id AND c.kind = 'human' AND c.two_way = 1
        AND c.used_at IS NULL AND c.voided_at IS NULL AND c.denied_at IS NULL
      WHERE r.id IS NOT NULL OR c.id IS NOT NULL;
  `;

export const runMigration596 = (superpipe({})('database.migrate.relay-qr-joins') as PipelineAPI)
  .input('db')
  .pipe((db: Database) => db.exec(schema), 'db', 'done')
  .end('done') as (db: Database) => void;
