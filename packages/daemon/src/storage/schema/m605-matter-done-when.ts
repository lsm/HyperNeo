import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration605 = (superpipe({})('database.migrate.matter-done-when') as PipelineAPI)
  .input('db')
  .pipe(
    (db: Database) => db.exec('ALTER TABLE neo_matters ADD COLUMN done_when TEXT'),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
