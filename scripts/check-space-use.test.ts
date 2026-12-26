import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SPACE_SCHEMA } from '../packages/space/src/storage/schema/space-schema';
import { registerSchemaExtension } from '../packages/daemon/src/storage/schema/extensions';
import { createTables, runMigrations } from '../packages/daemon/src/storage/schema/index';
import { Database } from '../packages/daemon/src/storage/sqlite-compat';
import { allowed, spaceTables } from './check-space-use';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const loader = 'packages/daemon/src/lib/space-module-loader.ts';
const fresh = 'packages/daemon/src/new.ts';
const importsSpace = "import type { A } from '../../space/src/a.ts';";
const namesTable = "db.prepare('SELECT id FROM space_tasks');";

function allowedStubs(): [string, string][] {
  const files = new Map<string, string[]>();
  for (const entry of allowed) {
    const [file, name] = entry.split(' ');
    files.set(file, [...(files.get(file) ?? []), name]);
  }
  return [...files].flatMap(([file, names], index): [string, string][] => {
    const classes = new Map<string, string[]>();
    const functions = names.filter((name) => !name.includes('.'));
    for (const [owner, member] of names.filter((n) => n.includes('.')).map((n) => n.split('.'))) {
      classes.set(owner, [...(classes.get(owner) ?? []), member]);
    }
    const declared = [
      ...functions.map((name) => `export function ${name}() {}`),
      ...[...classes].map(
        ([owner, members]) =>
          `export class ${owner} { ${members.map((m) => `${m}() {}`).join(' ')} }\nnew ${owner}();`
      ),
    ];
    const used = [
      ...functions.map((name) => `${name}();`),
      ...[...classes].flatMap(([owner, members]) => members.map((m) => `new ${owner}().${m}();`)),
    ];
    const from = file.replace('packages/', '../../');
    return [
      [file, declared.join('\n')],
      [
        `packages/space/src/allowed-${index}.ts`,
        `import { ${[...functions, ...classes.keys()].join(', ')} } from '${from}';\n${used.join('\n')}`,
      ],
    ];
  });
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'space-use-'));
  roots.push(root);
  const put = (path: string, text: string) => {
    const file = join(root, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
  };
  put(loader, "await import('../../../space/src/daemon-module.ts');");
  for (const [path, text] of allowedStubs()) put(path, text);
  const run = () => {
    const result = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, 'check-space-use.ts'), root],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
  };
  const remove = (path: string) => rmSync(join(root, path));
  return { put, remove, run };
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

const helper = 'packages/daemon/src/helper.ts';
const spaceUser = 'packages/space/src/user.ts';
const daemonHelper = `export function shared() {}
export class Door {
  open() {}
  private shut() {}
}`;
const usesBoth = `import { Door, shared } from '../../daemon/src/helper.ts';
shared();
new Door().open();`;

test('a daemon export and method only Space uses fail', () => {
  const f = fixture();
  f.put(helper, daemonHelper);
  f.put(spaceUser, usesBoth);
  const result = f.run();
  for (const name of ['shared', 'Door', 'Door.open']) {
    expect(result.output).toContain(`${helper} ${name} is used only by packages/space`);
  }
  expect(result.code).toBe(1);
});

test('a daemon export the daemon also uses passes, and tests do not count as use', () => {
  const f = fixture();
  f.put(helper, daemonHelper);
  f.put(spaceUser, usesBoth);
  f.put('packages/daemon/src/own.ts', usesBoth.replace('../../daemon/src/', './'));
  expect(f.run().code).toBe(0);
  f.put('packages/daemon/src/own.ts', '');
  f.put('packages/daemon/tests/own.test.ts', usesBoth.replace('../../daemon/src/', '../src/'));
  expect(f.run().code).toBe(1);
});

test('an allowed export the daemon now uses must leave the list', () => {
  const f = fixture();
  f.put(fresh, "import { asRecord } from './lib/record.ts';\nasRecord();");
  const result = f.run();
  expect(result.output).toContain('asRecord is allowed but not Space-only');
  expect(result.code).toBe(1);
});

test('an allowed export whose file is gone must leave the list', () => {
  const f = fixture();
  f.remove('packages/daemon/src/lib/record.ts');
  const result = f.run();
  expect(result.output).toContain('asRecord is allowed but not Space-only');
  expect(result.code).toBe(1);
});

test.each(['packages/web/vite.config.ts', 'scripts/probe.ts'])('a use in %s counts', (path) => {
  const f = fixture();
  f.put(helper, daemonHelper);
  f.put(spaceUser, usesBoth);
  const from = path.startsWith('scripts') ? '../packages/daemon/src/' : '../daemon/src/';
  f.put(path, usesBoth.replace('../../daemon/src/', from));
  expect(f.run().code).toBe(0);
});
