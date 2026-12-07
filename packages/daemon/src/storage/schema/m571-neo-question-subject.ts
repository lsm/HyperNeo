import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration571 = (
  superpipe({})('database.migrate.neo-question-subject') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) => {
      const columns = db.prepare('PRAGMA table_info(neo_questions)').all() as { name: string }[];
      return columns.length > 0 && !columns.some(({ name }) => name === 'subject_json');
    },
    'db',
    'needed'
  )
  .pipe(
    (needed: boolean, db: Database) => {
      if (needed)
        db.exec(
          'ALTER TABLE neo_questions ADD COLUMN subject_json TEXT CHECK (subject_json IS NULL OR json_valid(subject_json))'
        );
    },
    ['needed', 'db'],
    'done'
  )
  .end('done') as (db: Database) => void;
