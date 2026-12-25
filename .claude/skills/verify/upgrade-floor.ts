import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const run = resolve(process.argv.at(-1) ?? '');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace', 'evidence', 'bin', 'data', 'tmp']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

const freePort = () => {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  assert.notEqual(port, 8399);
  return port;
};

async function start(dbPath: string, space: boolean, refused = false) {
  let log = '';
  let exited = false;
  const port = freePort();
  const child = spawn(process.execPath, [resolve('packages/cli/main.ts'), '--port', String(port), '--host', '127.0.0.1', '--db-path', dbPath], {
    env: {
      HOME: join(run, 'home'), TMPDIR: join(run, 'tmp'), PATH: `${join(run, 'bin')}:/usr/bin:/bin`, NODE_ENV: 'test',
      HYPERNEO_DATA_DIR: join(run, 'data'), HYPERNEO_WORKSPACE_PATH: join(run, 'workspace'), LOG_LEVEL: 'warn',
      ...(space ? { HYPERNEO_SPACE: 'on' } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = new Promise<number | null>((settle) => child.once('close', (code) => { exited = true; settle(code); }));
  child.stdout.on('data', (data) => { log += data; });
  child.stderr.on('data', (data) => { log += data; });
  const end = Date.now() + 60_000;
  while (!(await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) && !exited) {
    assert(Date.now() < end, `daemon did not start: ${log.slice(-1500)}`);
    await Bun.sleep(100);
  }
  if (refused) {
    assert(exited, 'the daemon must refuse this database');
    assert.notEqual(await done, 0);
    return log;
  }
  assert(!exited, log.slice(-1500));
  child.kill('SIGTERM');
  assert.equal(await done, 0, log.slice(-1500));
  assert.doesNotMatch(log, /no such (table|column)/);
  assert.doesNotMatch(log, /\b(ERROR|\[error\])/);
  return log;
}

const fixture = (name: string) =>
  readFileSync(resolve(`packages/daemon/tests/unit/4-space-storage/storage/migrations/fixtures/schema-baseline/${name}`), 'utf8');

function seed(name: string, sql: string, extra = '') {
  const path = join(run, `data/${name}.db`);
  const db = new Database(path);
  db.exec(sql);
  db.exec(`INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata)
    VALUES ('kept', 'Kept', '2026-01-01', '2026-01-01', 'ended', '{}', '{}'); ${extra}`);
  db.close();
  return path;
}

function schema(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return {
      objects: db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name").all() as { type: string; name: string; sql: string }[],
      markers: db.prepare('SELECT key, applied_at FROM migration_markers ORDER BY key').all(),
      session: db.prepare("SELECT title FROM sessions WHERE id = 'kept'").get(),
    };
  } finally {
    db.close();
  }
}
const names = (path: string) => schema(path).objects.map((row) => `${row.type} ${row.name}`);

const freshOff = join(run, 'data/fresh-off.db');
await start(freshOff, false);
const freshOn = join(run, 'data/fresh-on.db');
await start(freshOn, true);

const upgradedOff = seed('upgraded-off', fixture('v0.77.0.sql'));
await start(upgradedOff, false);
assert.deepEqual(names(upgradedOff), names(freshOff));
assert.deepEqual(schema(upgradedOff).session, { title: 'Kept' });

const upgradedOn = seed('upgraded-on', fixture('v0.77.0-space.sql'));
await start(upgradedOn, true);
assert.deepEqual(names(upgradedOn), names(freshOn));
assert.deepEqual(schema(upgradedOn).session, { title: 'Kept' });

await start(upgradedOff, true);
assert.deepEqual(names(upgradedOff), names(freshOn), 'turning Space on later adds its tables');
assert.deepEqual(schema(upgradedOff).session, { title: 'Kept' });

const refusals: Record<string, string> = {};
for (const [name, sql, change, space, message] of [
  ['older', 'v0.77.0.sql', "DELETE FROM migration_markers WHERE key = 'migration_607';", false, 'Start this database once with v0.77.0'],
  ['space-behind', 'v0.77.0-space.sql', "DELETE FROM migration_markers WHERE key = 'space_migration_444';", true, 'with v0.77.0 and "space" turned on'],
] as const) {
  const path = seed(name, fixture(sql), change);
  const before = schema(path);
  const log = await start(path, space, true);
  assert(log.includes(message), log.slice(-1500));
  assert.deepEqual(schema(path), before, 'a refused database is left as it was');
  assert(existsSync(path));
  refusals[name] = message;
}

writeFileSync(join(run, 'evidence/upgrade-floor.json'), JSON.stringify({
  freshOff: names(freshOff).length, freshOn: names(freshOn).length, refusals, pass: true,
}, null, 2));
console.log(`PASS: v0.77.0 databases open like fresh ones; older ones are refused unchanged (off=${names(freshOff).length} on=${names(freshOn).length})`);
