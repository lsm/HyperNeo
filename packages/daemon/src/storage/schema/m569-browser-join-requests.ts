import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

const JOIN_COLUMNS = [
  'browser_join INTEGER NOT NULL DEFAULT 0',
  'client_address TEXT',
  'device_id TEXT',
];

export const runMigration569 = (
  superpipe({})('database.migrate.browser-join-requests') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) => {
      const columns = db.prepare('PRAGMA table_info(pairing_requests)').all() as { name: string }[];
      for (const column of JOIN_COLUMNS)
        if (!columns.some(({ name }) => column.startsWith(`${name} `)))
          db.exec(`ALTER TABLE pairing_requests ADD COLUMN ${column}`);
    },
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
