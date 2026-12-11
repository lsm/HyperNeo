import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration588 = (
  superpipe({})('database.migrate.neo-todo-live-since') as PipelineAPI
)
  .input(['db'])
  .pipe((db: Database) => db.prepare('PRAGMA table_info(neo_todo_sessions)').all(), 'db', 'columns')
  .pipe(
    (columns: { name: string }[], db: Database) => {
      if (!columns.some(({ name }) => name === 'live_since'))
        db.exec('ALTER TABLE neo_todo_sessions ADD COLUMN live_since INTEGER');
    },
    ['columns', 'db'],
    'done'
  )
  .end('done') as (db: Database) => void;
