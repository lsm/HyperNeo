import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration608 = (superpipe({})('neo.migration.proposal-done-when') as PipelineAPI)
  .input(['db'])
  .pipe((db: Database) => {
    const columns = db.prepare('PRAGMA table_info(neo_matter_proposals)').all() as {
      name: string;
    }[];
    if (!columns.some(({ name }) => name === 'done_when'))
      db.exec('ALTER TABLE neo_matter_proposals ADD COLUMN done_when TEXT');
  }, 'db')
  .end() as (db: Database) => void;
