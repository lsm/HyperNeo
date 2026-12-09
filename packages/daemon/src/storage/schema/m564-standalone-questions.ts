import type { Database } from '../sqlite-compat.ts';
import { rebuildMigrationTable } from './rebuild-migration-table.ts';

function rebuild(db: Database, table: string, constraint: string): void {
  const { sql } = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(table) as { sql: string };
  rebuildMigrationTable(
    db,
    table,
    `${table}_m564`,
    sql.replace('ask_id TEXT NOT NULL', 'ask_id TEXT').replace(/\)\s*$/, `${constraint})`)
  );
}

export function runMigration564(db: Database): void {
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
