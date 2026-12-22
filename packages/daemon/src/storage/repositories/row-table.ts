import type { Database } from '../sqlite-compat.ts';
import type { SQLiteValue } from '../types.ts';

type Cell = {
  read(stored: unknown): unknown;
  write(value: unknown): SQLiteValue;
  omitNull?: true;
};
type Row = Record<string, unknown>;

const orNull = (value: unknown) => (value ?? null) as SQLiteValue;
export const text: Cell = { read: (stored) => stored, write: orNull };
export const optional: Cell = { read: (stored) => stored ?? undefined, write: orNull };
export const flag: Cell = { read: (stored) => stored === 1, write: (value) => (value ? 1 : 0) };
export const json: Cell = {
  read: (stored) => JSON.parse(stored as string),
  write: (value) => JSON.stringify(value),
};

export const omittable: Cell = { ...text, omitNull: true };
export const omittableJson: Cell = {
  read: json.read,
  write: (value) => (value === undefined ? null : JSON.stringify(value)),
  omitNull: true,
};

const snake = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

export function rowTable<T extends object>(
  db: Database,
  table: string,
  columns: Record<keyof T, Cell>
) {
  const cells = Object.entries<Cell>(columns).map(([name, cell]) => ({
    name,
    column: snake(name),
    ...cell,
  }));
  const decode = (row: unknown) =>
    Object.fromEntries(
      cells
        .filter(({ column, omitNull }) => !omitNull || (row as Row)[column] != null)
        .map(({ name, column, read }) => [name, read((row as Row)[column])])
    ) as T;
  const select = (where: string) => db.prepare(`SELECT * FROM ${table} ${where}`);
  return {
    find(where: string, ...values: SQLiteValue[]): T | null {
      const row = select(`WHERE ${where}`).get(...values);
      return row ? decode(row) : null;
    },
    list: (where: string, ...values: SQLiteValue[]): T[] =>
      select(where)
        .all(...values)
        .map(decode),
    taken: (column: string, value: string, excludeId?: string): boolean =>
      db
        .prepare(`SELECT 1 FROM ${table} WHERE ${column} = ?${excludeId ? ' AND id != ?' : ''}`)
        .get(...(excludeId ? [value, excludeId] : [value])) !== null,
    insert(values: { [K in keyof T]?: T[K] }): void {
      const used = cells.filter(({ name }) => name in values);
      db.prepare(
        `INSERT INTO ${table} (${used.map(({ column }) => column).join(', ')})
         VALUES (${used.map(() => '?').join(', ')})`
      ).run(...used.map(({ name, write }) => write((values as Row)[name])));
    },
    changes(
      patch: object,
      editable: { [K in keyof T]?: 'ifDefined' | 'ifPresent' }
    ): { sets: string[]; values: SQLiteValue[] } {
      const given = patch as Row;
      const used = cells.filter(({ name }) => {
        const rule = editable[name as keyof T];
        return rule && (rule === 'ifPresent' ? name in given : given[name] !== undefined);
      });
      return {
        sets: used.map(({ column }) => `${column} = ?`),
        values: used.map(({ name, write }) => write(given[name])),
      };
    },
  };
}
