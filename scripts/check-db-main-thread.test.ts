import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const baselinePath = 'scripts/main-thread-sync-baseline.json';
const repo = join(import.meta.dir, '..');
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const open =
  "import { DatabaseSync } from 'node:sqlite';\nconst db = new DatabaseSync(':memory:');\n";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'main-thread-sync-'));
  roots.push(root);
  const put = (path: string, text: string) => {
    const file = join(root, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
  };
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: root });
    expect(result.exitCode).toBe(0);
  };
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  put(
    'packages/daemon/tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        lib: ['ESNext'],
        module: 'ESNext',
        target: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        types: ['node'],
      },
      include: ['src/**/*', '../space/src/**/*'],
    })
  );
  symlinkSync(
    join(repo, 'packages/daemon/node_modules'),
    join(root, 'packages/daemon/node_modules')
  );
  put('.gitignore', 'node_modules\n');
  put('packages/daemon/src/main.ts', `${open}db.prepare('SELECT 1');\n`);
  const baseline: Record<string, Record<string, number>> = {
    'packages/daemon/src/main.ts': { db: 2 },
  };
  const save = () => put(baselinePath, JSON.stringify(baseline));
  save();
  git('add', '.');
  git('commit', '-qm', 'baseline');
  const run = (ref = 'HEAD', ...flags: string[]) => {
    const result = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, 'check-db-main-thread.ts'), root, ref, ...flags],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
  };
  const read = () => JSON.parse(readFileSync(join(root, baselinePath), 'utf8'));
  return { put, run, baseline, save, read };
}

test('an added SQLite call in a new main-thread file fails and names the line', () => {
  const f = fixture();
  f.put('packages/daemon/src/new.ts', `${open}db.prepare('SELECT 2');\n`);
  const result = f.run();
  expect(result.output).toContain('packages/daemon/src/new.ts db: 2 > baseline 0');
  expect(result.output).toContain('packages/daemon/src/new.ts:3 prepare');
  expect(result.code).toBe(1);
});

test('executing a previously prepared statement counts as a call', () => {
  const f = fixture();
  f.put('packages/daemon/src/main.ts', `${open}const s = db.prepare('SELECT 1');\ns.all();\n`);
  const result = f.run();
  expect(result.output).toContain('packages/daemon/src/main.ts:4 all');
  expect(result.code).toBe(1);
});

test('a non-SQLite method named prepare is not counted', () => {
  const f = fixture();
  f.put(
    'packages/daemon/src/other.ts',
    'const x = { prepare() {}, run() {} };\nx.prepare();\nx.run();\n'
  );
  const result = f.run();
  expect(result.output).toContain('db: 2 direct main-thread calls (baseline 2)');
  expect(result.code).toBe(0);
});

test('a synchronous file read fails while the async read passes', () => {
  const f = fixture();
  f.put(
    'packages/daemon/src/io.ts',
    "import { readFile } from 'node:fs/promises';\nvoid readFile('x');\n"
  );
  expect(f.run().code).toBe(0);
  f.put(
    'packages/daemon/src/io.ts',
    "import { readFileSync } from 'node:fs';\nreadFileSync('x');\n"
  );
  const result = f.run();
  expect(result.output).toContain('packages/daemon/src/io.ts io: 1 > baseline 0');
  expect(result.code).toBe(1);
  f.put(
    'packages/daemon/src/io.ts',
    "import { realpathSync } from 'node:fs';\nrealpathSync.native('x');\n"
  );
  expect(f.run().output).toContain('packages/daemon/src/io.ts:2 native');
});

test('the Space package is checked', () => {
  const f = fixture();
  f.put('packages/space/src/action.ts', `${open}db.exec('SELECT 2');\n`);
  const result = f.run();
  expect(result.output).toContain('packages/space/src/action.ts db: 2 > baseline 0');
  expect(result.code).toBe(1);
});

test('lifecycle files and worker entrypoints are exempt; a file merely named worker is not', () => {
  const f = fixture();
  f.put('packages/daemon/src/storage/schema/m999.ts', `${open}db.exec('SELECT 1');\n`);
  f.put('packages/space/src/storage/schema/m998.ts', `${open}db.exec('SELECT 1');\n`);
  f.put('packages/daemon/src/storage/database-lock.ts', `${open}db.exec('BEGIN');\n`);
  f.put('packages/daemon/src/storage/db-gateway/db-gateway-worker.ts', `${open}db.exec('');\n`);
  expect(f.run().code).toBe(0);
  f.put('packages/daemon/src/new-worker.ts', `${open}db.exec('');\n`);
  expect(f.run().code).toBe(1);
});

test('raising the baseline fails even if the source fits the new ceiling', () => {
  const f = fixture();
  f.baseline['packages/daemon/src/main.ts'].db = 3;
  f.put('packages/daemon/src/main.ts', `${open}db.prepare('SELECT 1');\ndb.exec('');\n`);
  f.save();
  const result = f.run();
  expect(result.output).toContain('baseline db total may only decrease (2 -> 3)');
  expect(result.code).toBe(1);
});

test('moving calls into a new file passes after --update; adding one does not', () => {
  const f = fixture();
  f.put('packages/daemon/src/main.ts', '');
  f.put('packages/daemon/src/moved.ts', `${open}db.prepare('SELECT 1');\n`);
  expect(f.run().code).toBe(1);
  expect(f.run('HEAD', '--update').code).toBe(0);
  expect(f.run().code).toBe(0);
  f.put('packages/daemon/src/moved.ts', `${open}db.prepare('SELECT 1');\ndb.exec('');\n`);
  const result = f.run('HEAD', '--update');
  expect(result.output).toContain('db: 3 > baseline 2');
  expect(result.code).toBe(1);
});

test('removing calls requires lowering the baseline, which --update does', () => {
  const f = fixture();
  f.put('packages/daemon/src/main.ts', '');
  const stale = f.run();
  expect(stale.output).toContain('db: 0 < baseline 2; run with --update');
  expect(stale.code).toBe(1);
  expect(f.run('HEAD', '--update').code).toBe(0);
  expect(f.read()).toEqual({});
  expect(f.run().code).toBe(0);
});

test('missing comparison ref fails closed', () => {
  expect(fixture().run('missing-ref').code).toBe(1);
});

test('a malformed baseline cannot disable the guard', () => {
  const f = fixture();
  f.put(baselinePath, '{"packages/daemon/src/main.ts":{"db":"many"}}');
  const result = f.run();
  expect(result.output).toContain('Invalid main-thread sync baseline');
  expect(result.code).toBe(1);
});

test('the CLI fixtures work when invoked from the daemon package', () => {
  const f = fixture();
  const original = process.cwd();
  try {
    process.chdir(join(import.meta.dir, '../packages/daemon'));
    const result = f.run();
    expect(result.output).toContain('db: 2 direct main-thread calls (baseline 2)');
    expect(result.code).toBe(0);
  } finally {
    process.chdir(original);
  }
});
