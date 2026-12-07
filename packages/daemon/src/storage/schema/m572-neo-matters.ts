import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

function renameMatterTable(db: Database): void {
  const { legacy_alter_table } = db.prepare('PRAGMA legacy_alter_table').get() as {
    legacy_alter_table: number;
  };
  db.exec('PRAGMA legacy_alter_table = OFF');
  try {
    db.transaction(() => {
      db.exec(`
        ALTER TABLE neo_asks RENAME TO neo_matters;

        DROP INDEX idx_neo_asks_project;
        DROP INDEX idx_neo_asks_session;
        DROP INDEX idx_neo_asks_goal;
        DROP INDEX idx_front_neo_asks_created;
        CREATE INDEX idx_neo_matters_project ON neo_matters(project_id, updated_at);
        CREATE INDEX idx_neo_matters_session ON neo_matters(session_id, status);
        CREATE INDEX idx_neo_matters_goal ON neo_matters(goal_id);
        CREATE INDEX idx_front_neo_matters_created ON neo_matters(created_at DESC, id DESC);

        DROP TRIGGER neo_card_search_ask_ai;
        DROP TRIGGER neo_card_search_ask_au;
        DROP TRIGGER neo_card_search_ask_ad;
        CREATE TRIGGER neo_card_search_matter_ai
        AFTER INSERT ON neo_matters BEGIN
          INSERT INTO neo_card_search_content (source, entity_id, ask_id, title, meta, body, updated_at)
          VALUES ('ask', new.id, new.id, new.title, new.request, new.outcome, new.updated_at);
        END;
        CREATE TRIGGER neo_card_search_matter_au
        AFTER UPDATE OF title, request, outcome, updated_at ON neo_matters BEGIN
          UPDATE neo_card_search_content
          SET title = new.title, meta = new.request, body = new.outcome, updated_at = new.updated_at
          WHERE source = 'ask' AND entity_id = new.id;
        END;
        CREATE TRIGGER neo_card_search_matter_ad
        AFTER DELETE ON neo_matters BEGIN
          DELETE FROM neo_card_search_content WHERE source = 'ask' AND entity_id = old.id;
        END;
      `);
    })();
  } finally {
    db.exec(`PRAGMA legacy_alter_table = ${legacy_alter_table}`);
  }
}

export const runMigration572 = (superpipe({})('database.migrate.neo-matters') as PipelineAPI)
  .input(['db'])
  .pipe(
    (db: Database) =>
      !db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'neo_matters'")
        .get(),
    'db',
    'needed'
  )
  .pipe(
    (needed: boolean, db: Database) => {
      if (needed) renameMatterTable(db);
    },
    ['needed', 'db'],
    'done'
  )
  .end('done') as (db: Database) => void;
