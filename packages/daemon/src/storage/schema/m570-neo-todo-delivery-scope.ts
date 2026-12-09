import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration570 = (
  superpipe({})('database.migrate.neo-todo-delivery-scope') as PipelineAPI
)
  .input(['db'])
  .pipe((db: Database) => db.prepare('PRAGMA table_info(neo_todos)').all(), 'db', 'columns')
  .pipe(
    (columns: { name: string }[]) =>
      columns.length > 0 && !columns.some(({ name }) => name === 'delivery_scope'),
    'columns',
    'needed'
  )
  .pipe(
    (needed: boolean, db: Database) => {
      if (needed)
        db.exec(
          "ALTER TABLE neo_todos ADD COLUMN delivery_scope TEXT CHECK (delivery_scope IS NULL OR delivery_scope IN ('design', 'implementation'))"
        );
    },
    ['needed', 'db'],
    'done'
  )
  .end('done') as (db: Database) => void;
