import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration575 = (superpipe({})('database.migrate.neo-todo-breakdown') as PipelineAPI)
  .input(['db'])
  .pipe((db: Database) => db.prepare('PRAGMA table_info(neo_todos)').all(), 'db', 'columns')
  .pipe(
    (columns: { name: string }[]) =>
      columns.length > 0 && !columns.some(({ name }) => name === 'breakdown_json'),
    'columns',
    'needed'
  )
  .pipe(
    (needed: boolean, db: Database) => {
      if (needed) db.exec('ALTER TABLE neo_todos ADD COLUMN breakdown_json TEXT');
    },
    ['needed', 'db'],
    'done'
  )
  .end('done') as (db: Database) => void;
