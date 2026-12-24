import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const baselinePath = 'scripts/space-use-baseline.json';
const loader = 'packages/daemon/src/lib/space-module-loader.ts';
const released = 'packages/daemon/src/storage/schema/m410-goal-journal.ts';
const old = 'packages/daemon/src/old.ts';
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
  const git = (...args: string[]) => {
    expect(Bun.spawnSync(['git', ...args], { cwd: root }).exitCode).toBe(0);
  };
  const list = (imports: string[], tables: string[]) =>
    put(baselinePath, JSON.stringify({ imports, tables }));
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  put(old, `${importsSpace}\n${namesTable}`);
  put(loader, "await import('../../../space/src/daemon-module.ts');");
  put(released, namesTable);
  list([old], [old]);
  git('add', '.');
  git('commit', '-qm', 'baseline');
  const run = (...args: string[]) => {
    const result = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, 'check-space-use.ts'), root, 'HEAD', ...args],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
  };
  const baseline = () => JSON.parse(readFileSync(join(root, baselinePath), 'utf8'));
  return { put, list, run, baseline };
}

test('the listed uses and the permanent exceptions pass', () => {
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

test('a permanent exception covers only its own kind', () => {
  const f = fixture();
  f.put(loader, namesTable);
  f.put(released, "import '../../../../space/src/a.ts';");
  const result = f.run();
  expect(result.output).toContain(`${loader} names a Space table`);
  expect(result.output).toContain(`${released} imports packages/space`);
  expect(result.code).toBe(1);
});

test('a list cannot grow, even with --update', () => {
  const f = fixture();
  f.put(fresh, namesTable);
  f.list([old], [fresh, old]);
  const result = f.run('--update');
  expect(result.output).toContain('may only shrink');
  expect(result.code).toBe(1);
});

test('a cleaned file must leave the list', () => {
  const f = fixture();
  f.put(old, namesTable);
  expect(f.run().output).toContain(`${old} no longer imports packages/space`);
  expect(f.run('--update').code).toBe(0);
  expect(f.baseline()).toEqual({ imports: [], tables: [old] });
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
