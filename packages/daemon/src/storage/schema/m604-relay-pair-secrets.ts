import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

const schema = `
  ALTER TABLE relay_qr_joins ADD COLUMN record TEXT;
  ALTER TABLE relay_qr_joins ADD COLUMN peer_certificate TEXT;
  ALTER TABLE relay_qr_joins ADD COLUMN pair_secret TEXT;
`;

export const runMigration604 = (superpipe({})('database.migrate.relay-pair-secrets') as PipelineAPI)
  .input('db')
  .pipe((db: Database) => db.exec(schema), 'db', 'done')
  .end('done') as (db: Database) => void;
