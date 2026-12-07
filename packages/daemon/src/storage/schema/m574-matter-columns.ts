import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration574 = (superpipe({})('database.migrate.matter-columns') as PipelineAPI)
  .input(['db'])
  .pipe(
    (db: Database) => {
      db.transaction(() => {
        db.exec(`
          ALTER TABLE neo_todos RENAME COLUMN ask_id TO matter_id;
          ALTER TABLE neo_questions RENAME COLUMN ask_id TO matter_id;
          ALTER TABLE neo_card_search_content RENAME COLUMN ask_id TO matter_id;
          ALTER TABLE neo_ask_inputs RENAME COLUMN ask_id TO matter_id;
          ALTER TABLE work_started_sessions RENAME COLUMN ask_id TO matter_id;
        `);
      })();
    },
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
