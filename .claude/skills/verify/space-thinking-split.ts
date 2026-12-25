import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

async function start(dbPath: string, space: boolean) {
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
  assert(!exited, log.slice(-1500));
  child.kill('SIGTERM');
  assert.equal(await done, 0, log.slice(-1500));
  assert.doesNotMatch(log, /no such (table|column)/);
  assert.doesNotMatch(log, /\b(ERROR|\[error\])/);
}

const dbPath = join(run, 'data/old.db');
{
  const db = new Database(dbPath);
  db.exec(readFileSync(resolve('packages/daemon/tests/unit/4-space-storage/storage/migrations/fixtures/schema-baseline/v0.77.0-space.sql'), 'utf8'));
  db.exec(`
    INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata)
      VALUES ('session-1', 'Old session', '2026-01-01', '2026-01-01', 'ended', '{"thinkingLevel":"xhigh"}', '{}');
    INSERT INTO spaces (id, slug, workspace_path, name, created_at, updated_at)
      VALUES ('space-1', 'space-1', '${join(run, 'workspace')}', 'Old space', 1, 1);
    INSERT INTO space_long_horizon_agents (id, space_id, handle, display_name, thinking_level, model_pool, created_at, updated_at)
      VALUES ('agent-1', 'space-1', 'reviewer', 'Reviewer', 'think48k', '[{"thinkingLevel":"think8k"}]', 1, 1);
    INSERT INTO space_workflows (id, space_id, name, created_at, updated_at) VALUES ('wf-1', 'space-1', 'Review', 1, 1);
    INSERT INTO space_workflow_nodes (id, workflow_id, name, config, created_at, updated_at)
      VALUES ('node-1', 'wf-1', 'review', '{"agents":[{"name":"reviewer","templateKey":"reviewer","thinkingLevel":"think16k"}]}', 1, 1);
  `);
  db.close();
}

function state() {
  const db = new Database(dbPath, { readonly: true });
  try {
    const text = (sql: string) => (db.prepare(sql).get() as { value: string }).value;
    const marked = (key: string) => !!db.prepare('SELECT 1 FROM migration_markers WHERE key = ?').get(key);
    return {
      daemonMarker: marked('migration_566'),
      spaceMarker: marked('space_migration_566'),
      session: JSON.parse(text("SELECT config AS value FROM sessions WHERE id = 'session-1'")).thinkingLevel,
      agent: text("SELECT thinking_level AS value FROM space_long_horizon_agents WHERE id = 'agent-1'"),
      pool: text("SELECT model_pool AS value FROM space_long_horizon_agents WHERE id = 'agent-1'"),
      step: JSON.parse(text("SELECT config AS value FROM space_workflow_nodes WHERE id = 'node-1'")).agents[0].thinkingLevel,
      tables: (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
        .map((row) => row.name),
    };
  } finally {
    db.close();
  }
}

await start(dbPath, false);
const off = state();
assert.deepEqual(
  [off.daemonMarker, off.spaceMarker, off.session, off.agent, off.pool, off.step],
  [true, false, 'xhigh', 'think48k', '[{"thinkingLevel":"think8k"}]', 'think16k']
);

await start(dbPath, true);
const on = state();
assert.deepEqual(
  [on.daemonMarker, on.spaceMarker, on.session, on.agent, on.pool, on.step],
  [true, true, 'xhigh', 'max', '[{"thinkingLevel":"low"}]', 'medium']
);

{
  const db = new Database(dbPath);
  db.exec("DELETE FROM migration_markers WHERE key = 'space_migration_566'");
  db.close();
}
await start(dbPath, true);
assert.deepEqual(state(), on, 'an already upgraded database is unchanged by the Space half');

writeFileSync(join(run, 'evidence/space-thinking-split.json'), JSON.stringify({ off, on, pass: true }, null, 2));
console.log(`PASS: Space rows waited for Space; tables off=${off.tables.length} on=${on.tables.length}`);
