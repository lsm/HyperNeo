import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

function rebuild(db: Database, table: string, constraint: string): void {
  const { sql } = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(table) as { sql: string };
  const objects = db
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL"
    )
    .all(table) as { sql: string }[];
  const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[])
    .map(({ name }) => `"${name}"`)
    .join(', ');
  const next = `${table}_m564`;
  db.exec(
    sql
      .replace(table, next)
      .replace('ask_id TEXT NOT NULL', 'ask_id TEXT')
      .replace(/\)\s*$/, `${constraint})`)
  );
  db.exec(`INSERT INTO ${next} (rowid, ${columns}) SELECT rowid, ${columns} FROM ${table}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${next} RENAME TO ${table}`);
  for (const object of objects) db.exec(object.sql);
}

function rebuildQuestionTables(db: Database): void {
  if (
    db.prepare("SELECT 1 FROM pragma_table_info('neo_questions') WHERE name = 'session_id'").get()
  )
    return;
  const { foreign_keys } = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
  const { legacy_alter_table } = db.prepare('PRAGMA legacy_alter_table').get() as {
    legacy_alter_table: number;
  };
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON');
  try {
    db.transaction(() => {
      rebuild(db, 'neo_card_search_content', '');
      rebuild(
        db,
        'neo_questions',
        `,
        session_id TEXT,
        CHECK ((ask_id IS NULL) <> (session_id IS NULL)),
        CHECK (ask_id IS NOT NULL OR
          (todo_id IS NULL AND json_type(todos) = 'array' AND json_array_length(todos) = 0))`
      );
    })();
  } finally {
    db.exec(
      `PRAGMA foreign_keys = ${foreign_keys}; PRAGMA legacy_alter_table = ${legacy_alter_table}`
    );
  }
}

export const runMigration564 = (superpipe({})('db.migrate.standalone-questions') as PipelineAPI)
  .input(['db'])
  .pipe(rebuildQuestionTables, 'db', 'migrated')
  .end('migrated') as (db: Database) => void;
