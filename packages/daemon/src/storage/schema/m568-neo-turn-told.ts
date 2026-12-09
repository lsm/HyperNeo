import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration568 = (superpipe({})('database.migrate.neo-turn-told') as PipelineAPI)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.exec(
        'CREATE TABLE IF NOT EXISTS neo_turn_told (id TEXT PRIMARY KEY, since INTEGER NOT NULL, times INTEGER NOT NULL)'
      ),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
