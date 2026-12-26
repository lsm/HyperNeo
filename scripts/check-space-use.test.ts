import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SPACE_SCHEMA } from '../packages/space/src/storage/schema/space-schema';
import { registerSchemaExtension } from '../packages/daemon/src/storage/schema/extensions';
import { createTables, runMigrations } from '../packages/daemon/src/storage/schema/index';
import { Database } from '../packages/daemon/src/storage/sqlite-compat';
import { spaceTables } from './check-space-use';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const loader = 'packages/daemon/src/lib/space-module-loader.ts';
const fresh = 'packages/daemon/src/new.ts';
const importsSpace = "import type { A } from '../../space/src/a.ts';";
const namesTable = "db.prepare('SELECT id FROM space_tasks');";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'space-use-'));
  roots.push(root);
  const put = (path: string, text: string) => {
    const file = join(root, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
  };
  put(loader, "await import('../../../space/src/daemon-module.ts');");
  const run = () => {
    const result = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, 'check-space-use.ts'), root],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
  };
  return { put, run };
}

test('the loader passes', () => {
  expect(fixture().run().code).toBe(0);
});

test.each([
  [importsSpace, 'imports packages/space'],
  ["export * from '@hyperneo/space';", 'imports packages/space'],
  ["await import('../../space/src/a.ts');", 'imports packages/space'],
  [namesTable, 'names a Space table'],
  ["const target = { table: 'spaces' };", 'names a Space table'],
])('a new file with %s fails', (text, message) => {
  const f = fixture();
  f.put(fresh, text);
  const result = f.run();
  expect(result.output).toContain(`${fresh} ${message}`);
  expect(result.code).toBe(1);
});

test('the word spaces and a space_id column pass', () => {
  const f = fixture();
  f.put(fresh, "const note = 'trim spaces'; db.prepare('SELECT space_id FROM sessions');");
  expect(f.run().code).toBe(0);
});

test.each([
  'interface SpaceThing {}',
  'export type Space = { id: string };',
  'export async function spaceStep() {}',
  'const spaceStep = (key: string) => key;',
  'const spaceStep = key => key;',
  'const spaceStep = async key => key;',
  'const spaceStep = <T>(key: T) => key;',
  'const spaceStep: (key: string) => string = key => key;',
  'const spaceStep: { (key: string): string; } = (key) => key;',
])('a new file declaring %s fails', (text) => {
  const f = fixture();
  f.put(fresh, text);
  const result = f.run();
  expect(result.output).toContain(`${fresh} declares a Space type or function`);
  expect(result.code).toBe(1);
});

test('the loader may declare Space names, and neutral words pass', () => {
  const f = fixture();
  f.put(loader, 'export function spaceModules() {}');
  f.put(
    fresh,
    'interface SpacerProps {} function isSpaceEnabled() {} const spaceId = input.id; const spaceName: string = input.name;'
  );
  expect(f.run().code).toBe(0);
});

test('the loader may import Space but not name its tables', () => {
  const f = fixture();
  f.put(loader, namesTable);
  const result = f.run();
  expect(result.output).toContain(`${loader} names a Space table`);
  expect(result.code).toBe(1);
});

test('every table only Space creates is checked for', () => {
  const tables = () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    return (rows as { name: string }[]).map((row) => row.name);
  };
  const daemon = tables();
  registerSchemaExtension(SPACE_SCHEMA);
  const added = tables().filter((name) => !daemon.includes(name));
  expect(added).toContain('space_tasks');
  expect(added.filter((name) => !/_fts_/.test(name) && !spaceTables.includes(name))).toEqual([]);
});
