import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration606 = (superpipe({})('database.migrate.drop-session-goals') as PipelineAPI)
  .input('db')
  .pipe(
    (db: Database) => {
      const linked = db
        .prepare("SELECT 1 FROM pragma_table_info('neo_matters') WHERE name = 'goal_id'")
        .get();
      if (!linked) return;
      db.transaction(() =>
        db.exec(`
          DROP INDEX IF EXISTS idx_neo_matters_goal;
          ALTER TABLE neo_matters DROP COLUMN goal_id;
          DROP TRIGGER immutable_matter_proposal;
          ALTER TABLE neo_matter_proposals DROP COLUMN goal_id;
          CREATE TRIGGER immutable_matter_proposal
            BEFORE UPDATE OF question_id, project_id, title, topic, request, source_plan, desktop_apps_json
            ON neo_matter_proposals
            BEGIN SELECT RAISE(ABORT, 'immutable_matter_proposal'); END;
          DROP TABLE IF EXISTS goal_journal;
          DROP TABLE IF EXISTS goal_questions;
          DROP TABLE IF EXISTS goal_steps;
          DROP TABLE IF EXISTS goal_events;
          DROP TABLE IF EXISTS goal_rounds;
          DROP TABLE IF EXISTS neo_goals;
          DELETE FROM activity_marks
            WHERE kind = 'goal' AND change_seq < (SELECT MAX(change_seq) FROM activity_marks);
          UPDATE activity_marks SET kind = 'desktop' WHERE kind = 'goal';
        `)
      )();
    },
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
