import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration578 = (superpipe({})('database.migrate.activity-marks') as PipelineAPI)
  .input(['db'])
  .pipe(
    (db: Database) => {
      db.exec(`CREATE TABLE IF NOT EXISTS activity_marks (
        kind TEXT NOT NULL CHECK(kind IN ('desktop', 'goal', 'schedule')),
        key TEXT NOT NULL,
        owner TEXT,
        change_seq INTEGER NOT NULL UNIQUE,
        at INTEGER NOT NULL,
        PRIMARY KEY(kind, key)
      )`);
    },
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
