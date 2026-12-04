import type { Database } from '../sqlite-compat.ts';

export function rebuildMigrationTable(
  db: Database,
  table: string,
  next: string,
  sql: string
): void {
  const objects = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL"
    )
    .all(table) as { sql: string }[];
  const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[])
    .map(({ name }) => `"${name.replaceAll('"', '""')}"`)
    .join(', ');
  db.exec(sql.replace(table, next));
  db.exec(`INSERT INTO ${next}(rowid, ${columns}) SELECT rowid, ${columns} FROM ${table}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${next} RENAME TO ${table}`);
  for (const object of objects) db.exec(object.sql);
}
