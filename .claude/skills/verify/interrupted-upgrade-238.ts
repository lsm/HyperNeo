import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

// Real daemon starts on three databases: a v0.41.0 upgrade that stopped right
// after marker 238, and fresh ones with Space off and on. Prints table lists so
// two checkouts can be compared.
const run = resolve(process.argv.at(-1) ?? '');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace', 'evidence', 'bin', 'data', 'tmp']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
const fixture = readFileSync(
  resolve('packages/daemon/tests/unit/4-space-storage/storage/migrations/fixtures/schema-baseline/v0.41.0.sql'),
  'utf8'
);

const freePort = () => {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  assert.notEqual(port, 8399);
  return port;
};

async function daemon(dbPath: string, space: boolean, use: (hub: MessageHub) => Promise<void>) {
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
  let transport: WebSocketClientTransport | null = null;
  try {
    const end = Date.now() + 60_000;
    // Any HTTP answer means the server is up; the web build is not needed here.
    while (!(await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) && !exited) {
      assert(Date.now() < end, `daemon did not start: ${log.slice(-1500)}`);
      await Bun.sleep(100);
    }
    assert(!exited, log.slice(-1500));
    const hub = new MessageHub({ defaultSessionId: 'global', timeout: 8000 });
    transport = new WebSocketClientTransport({
      url: `ws://127.0.0.1:${port}/ws`, autoReconnect: false,
      createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
    });
    hub.registerTransport(transport);
    await transport.initialize();
    await use(hub);
  } finally {
    await transport?.close();
    child.kill('SIGTERM');
    assert.equal(await done, 0, log.slice(-1500));
  }
  assert.doesNotMatch(log, /no such (table|column)/);
  assert.doesNotMatch(log, /\b(ERROR|\[error\])/);
  return log;
}

const extensions = async (hub: MessageHub) =>
  (await hub.request<{ extensions: { id: string }[] }>('operation.invoke', { name: 'daemon.extensions', input: {} }))
    .extensions.map((extension) => extension.id);

function read<T>(dbPath: string, query: (db: Database) => T): T {
  const db = new Database(dbPath, { readonly: true });
  try {
    return query(db);
  } finally {
    db.close();
  }
}
const tables = (db: Database) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map((row) => row.name);
const state = (dbPath: string) => read(dbPath, (db) => ({
  migration228: !!db.prepare("SELECT 1 FROM migration_markers WHERE key = 'migration_228'").get(),
  step: JSON.parse((db.prepare("SELECT config FROM space_workflow_nodes WHERE id = 'node-1'").get() as { config: string }).config),
  template: db.prepare("SELECT key, handle, display_name FROM space_agent_templates WHERE key = 'migrated.agent.agent-old'").get() ?? null,
  artifactType: (db.prepare("SELECT artifact_type FROM workflow_run_artifacts WHERE id = 'artifact-old'").get() as { artifact_type: string }).artifact_type,
  tables: tables(db),
}));

const interrupted = join(run, 'data/interrupted.db');
{
  const db = new Database(interrupted);
  db.exec(fixture);
  db.exec("DELETE FROM migration_markers WHERE key BETWEEN 'migration_228' AND 'migration_237'");
  db.exec(`
    INSERT INTO spaces (id, slug, workspace_path, name, created_at, updated_at)
      VALUES ('space-1', 'space-1', '${join(run, 'workspace')}', 'Old space', 1, 1);
    INSERT INTO space_long_horizon_agents (id, space_id, handle, display_name, instructions, created_at, updated_at)
      VALUES ('agent-old', 'space-1', 'reviewer', 'Reviewer', 'Review the change.', 1, 1);
    INSERT INTO space_workflows (id, space_id, name, created_at, updated_at) VALUES ('wf-1', 'space-1', 'Review', 1, 1);
    INSERT INTO space_workflow_runs (id, space_id, workflow_id, title, created_at, updated_at)
      VALUES ('run-1', 'space-1', 'wf-1', 'Run', 1, 1);
    INSERT INTO workflow_run_artifacts (id, run_id, node_id, artifact_type, artifact_key, data, created_at, updated_at)
      VALUES ('artifact-old', 'run-1', 'node-1', 'pr', '', '{"url":"https://example.com/pr/1"}', 1, 1);
  `);
  db.prepare(
    "INSERT INTO space_workflow_nodes (id, workflow_id, name, config, created_at, updated_at) VALUES ('node-1', 'wf-1', 'review', ?, 1, 1)"
  ).run(JSON.stringify({ agents: [{ agentId: 'agent-old', name: 'reviewer' }] }));
  db.close();
}

const evidence: Record<string, unknown> = {};
await daemon(interrupted, false, async (hub) => { evidence.offExtensions = await extensions(hub); });
const off = state(interrupted);
evidence.interruptedSpaceOff = { ...off, tables: off.tables.length };
assert.equal(off.migration228, false);
assert.deepEqual(off.step.agents, [{ agentId: 'agent-old', name: 'reviewer' }]);
assert.equal(off.template, null);
assert.equal(off.artifactType, 'pr', 'the workflow artifact repair belongs to Space');

await daemon(interrupted, true, async (hub) => {
  evidence.onExtensions = await extensions(hub);
  const listed = await hub.request<{ id: string }[] | { spaces: { id: string }[] }>('operation.invoke', { name: 'space.list', input: {} });
  evidence.spacesListed = (Array.isArray(listed) ? listed : listed.spaces).map((space) => space.id);
});
const on = state(interrupted);
evidence.interruptedSpaceOn = { ...on, tables: on.tables.length };
assert.equal(on.migration228, true);
assert.equal(on.step.agents[0].templateKey, 'migrated.agent.agent-old');
assert.deepEqual(on.template, { key: 'migrated.agent.agent-old', handle: 'reviewer', display_name: 'Reviewer' });
assert.deepEqual(evidence.spacesListed, ['space-1']);
assert.equal(on.artifactType, 'link');

const freshOff = join(run, 'data/fresh-off.db');
await daemon(freshOff, false, async () => {});
const freshOn = join(run, 'data/fresh-on.db');
await daemon(freshOn, true, async () => {});
const freshOffTables = read(freshOff, tables);
const freshOnTables = read(freshOn, tables);
await daemon(freshOff, true, async () => {});
const laterOnTables = read(freshOff, tables);
assert.deepEqual(laterOnTables, freshOnTables, 'turning Space on later gives the fresh Space-on tables');
assert.deepEqual(on.tables, freshOnTables, 'the upgraded v0.41.0 database ends with the fresh Space-on tables');
const result = {
  ...evidence,
  tables: { freshOff: freshOffTables, freshOn: freshOnTables, laterOn: laterOnTables, upgradedOn: on.tables, upgradedOff: off.tables },
  pass: true,
};
writeFileSync(join(run, 'evidence/interrupted-upgrade-238.json'), JSON.stringify(result, null, 2));
console.log(`PASS: 228 waited with Space off and converted the step once Space was on; tables freshOff=${freshOffTables.length} freshOn=${freshOnTables.length} upgradedOn=${on.tables.length}`);
