import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration580 = (
  superpipe({})('database.migrate.neo-matter-proposals') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS neo_matter_proposals (
          question_id TEXT PRIMARY KEY NOT NULL REFERENCES neo_questions(id),
          project_id TEXT,
          goal_id TEXT,
          title TEXT NOT NULL,
          topic TEXT,
          request TEXT NOT NULL,
          source_plan TEXT,
          desktop_apps_json TEXT CHECK (desktop_apps_json IS NULL OR json_valid(desktop_apps_json)),
          matter_id TEXT REFERENCES neo_matters(id)
        );
        CREATE TRIGGER IF NOT EXISTS immutable_matter_proposal
          BEFORE UPDATE OF question_id, project_id, goal_id, title, topic, request, source_plan, desktop_apps_json
          ON neo_matter_proposals
          BEGIN SELECT RAISE(ABORT, 'immutable_matter_proposal'); END`);
        if (
          !db
            .prepare(
              "SELECT 1 FROM pragma_table_info('neo_questions') WHERE name = 'input_message_id'"
            )
            .get()
        )
          db.exec('ALTER TABLE neo_questions ADD COLUMN input_message_id TEXT');
      })(),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
