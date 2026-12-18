import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { flag, json, optional, rowTable, text } from '../../../src/storage/repositories/row-table';
import { Database } from '../../../src/storage/sqlite-compat';

type Example = {
  id: string;
  displayName: string;
  optionalValue?: string;
  enabled: boolean;
  config: { value: number };
};

describe('rowTable', () => {
  let db: Database;
  let table: ReturnType<typeof rowTable<Example>>;

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(
      'CREATE TABLE examples (id TEXT PRIMARY KEY, display_name TEXT, optional_value TEXT, enabled INTEGER, config TEXT)'
    );
    table = rowTable<Example>(db, 'examples', {
      id: text,
      displayName: text,
      optionalValue: optional,
      enabled: flag,
      config: json,
    });
  });

  afterEach(() => db.close());

  it('maps inserts and reads through the column definitions', () => {
    table.insert({
      id: 'one',
      displayName: 'First',
      enabled: false,
      config: { value: 1 },
    });
    table.insert({
      id: 'two',
      displayName: 'Second',
      optionalValue: 'present',
      enabled: true,
      config: { value: 2 },
    });

    expect(table.find('id = ?', 'one')).toEqual({
      id: 'one',
      displayName: 'First',
      optionalValue: undefined,
      enabled: false,
      config: { value: 1 },
    });
    expect(table.list('WHERE enabled = 1')).toEqual([
      {
        id: 'two',
        displayName: 'Second',
        optionalValue: 'present',
        enabled: true,
        config: { value: 2 },
      },
    ]);
    expect(table.find('id = ?', 'missing')).toBeNull();
    expect(table.taken('display_name', 'First')).toBe(true);
    expect(table.taken('display_name', 'First', 'one')).toBe(false);
  });

  it('derives updates from presence and defined-value rules', () => {
    expect(
      table.changes(
        {
          displayName: undefined,
          optionalValue: undefined,
          enabled: false,
          config: { value: 3 },
          id: 'ignored',
        },
        {
          displayName: 'ifDefined',
          optionalValue: 'ifPresent',
          enabled: 'ifDefined',
          config: 'ifDefined',
        }
      )
    ).toEqual({
      sets: ['optional_value = ?', 'enabled = ?', 'config = ?'],
      values: [null, 0, '{"value":3}'],
    });
    expect(table.changes({}, { displayName: 'ifPresent' })).toEqual({ sets: [], values: [] });
  });
});
