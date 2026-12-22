import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

const schema = `
  ALTER TABLE paired_devices ADD COLUMN pairing_attempt INTEGER;
  ALTER TABLE paired_devices ADD COLUMN pairing_via_relay INTEGER;
`;

export const runMigration601 = (superpipe({})('database.migrate.pairing-recovery') as PipelineAPI)
  .input('db')
  .pipe((db: Database) => db.exec(schema), 'db', 'done')
  .end('done') as (db: Database) => void;
