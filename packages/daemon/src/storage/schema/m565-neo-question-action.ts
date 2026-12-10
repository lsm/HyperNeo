import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration565 = (
  superpipe({})('database.migrate.neo-question-action') as PipelineAPI
)
  .input(['db'])
  .pipe((db: Database) => db.prepare('PRAGMA table_info(neo_questions)').all(), 'db', 'columns')
  .pipe(
    (columns: { name: string }[]) =>
      columns.length > 0 && !columns.some(({ name }) => name === 'action_json'),
    'columns',
    'needed'
  )
  .pipe(
    (needed: boolean, db: Database) => {
      if (needed)
        db.exec(
          'ALTER TABLE neo_questions ADD COLUMN action_json TEXT CHECK (action_json IS NULL OR json_valid(action_json))'
        );
    },
    ['needed', 'db'],
    'done'
  )
  .end('done') as (db: Database) => void;
