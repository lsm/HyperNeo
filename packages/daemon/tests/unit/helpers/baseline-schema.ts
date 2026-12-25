import spaceBaseline from '../../../../space/src/storage/schema/baseline-space-v077.json' with {
  type: 'json',
};
import coreBaseline from '../../../src/storage/schema/baseline-v077.json' with { type: 'json' };
import type { Database } from '../../../src/storage/sqlite-compat';

const definition =
  /^CREATE\s+(?:UNIQUE\s+|VIRTUAL\s+)?(TABLE|INDEX|TRIGGER|VIEW)\s+(?:IF NOT EXISTS\s+)?["'`]?(\w+)/i;

const objects = [...coreBaseline, ...spaceBaseline].map((sql) => {
  const [, type, name] = definition.exec(sql)!;
  const table = /\sON\s+["'`]?(\w+)/i.exec(sql)?.[1];
  return { sql, type: type.toUpperCase(), name, table };
});

const tableNames = objects.filter(({ type }) => type === 'TABLE').map(({ name }) => name);

function exists(db: Database, name: string): boolean {
  return !!db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(name);
}

export function installBaseline(db: Database, ...names: string[]): void {
  const tables: string[] = [];
  for (const name of names) {
    const object = objects.find((candidate) => candidate.name === name);
    if (!object) throw new Error(`${name} is not in the schema baseline`);
    if (object.type === 'TABLE') {
      tables.push(name);
      if (exists(db, name)) {
        if (db.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get())
          throw new Error(`${name} already has rows`);
        db.exec(`DROP TABLE "${name}"`);
      }
      db.exec(object.sql);
    } else if (!exists(db, name)) db.exec(object.sql);
  }
  for (const { sql, type, name, table } of objects) {
    if (type === 'TABLE' || !table || exists(db, name)) continue;
    const uses = tableNames.filter((candidate) => new RegExp(`\\b${candidate}\\b`).test(sql));
    if (uses.some((use) => tables.includes(use)) && uses.every((use) => exists(db, use)))
      db.exec(sql);
  }
}
