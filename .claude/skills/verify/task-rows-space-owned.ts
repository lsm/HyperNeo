import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { registerSchemaExtension } from '../../../packages/daemon/src/storage/schema/extensions.ts';
import { createTables, runMigrations } from '../../../packages/daemon/src/storage/schema/index.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { DEBOUNCE_SPACE_TASK_FEEDS_MS } from '../../../packages/space/src/live-query/task-messages.ts';
import { SPACE_SCHEMA } from '../../../packages/space/src/storage/schema/space-schema.ts';

const run = resolve(process.argv.at(-1) ?? '');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace', 'evidence', 'bin']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
const fixtures = 'packages/daemon/tests/unit/4-space-storage/storage/migrations/fixtures/schema-baseline';
const PROJECTION = [
  'idx_task_message_rows_task', 'task_message_bodies_ai', 'task_message_bodies_au', 'task_message_rows', 'task_message_rows_ad',
  'task_message_rows_ai', 'task_message_rows_au', 'task_message_rows_reassigned', 'task_message_rows_unassigned',
];

const freshTables = () => {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((row) => row.name);
  db.close();
  return names;
};
const daemonTables = freshTables();
registerSchemaExtension(SPACE_SCHEMA);
const spaceTables = freshTables().filter((name) => !daemonTables.includes(name));

const open = <T>(name: string, use: (db: Database) => T, readonly = true): T => {
  const db = new Database(join(run, name, 'daemon.db'), readonly ? { readonly: true } : undefined);
  try { return use(db); } finally { db.close(); }
};
const projection = (name: string) => open(name, (db) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%task_message_%' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((row) => row.name));
const tableRows = (name: string) => open(name, (db) => Object.fromEntries(
  (db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string; sql: string }[])
    .filter((table) => spaceTables.includes(table.name) || table.name === 'task_message_rows')
    .map((table) => [table.name, { sql: table.sql, rows: db.prepare(`SELECT * FROM "${table.name}"`).all().map((row) => JSON.stringify(row)).sort() }])));

type Door = { hub: MessageHub; feed(query: string, params: unknown[]): Promise<string[]> };

async function daemon(name: string, space: 'on' | 'off', use: (door: Door) => Promise<void>) {
  let log = '';
  let exited = false;
  const data = join(run, name);
  const child = spawn(process.execPath, [resolve('packages/daemon/main.ts')], {
    env: {
      HOST: '127.0.0.1', HYPERNEO_PORT: '0', DB_PATH: join(data, 'daemon.db'),
      HOME: join(run, 'home'), TMPDIR: join(run, 'tmp'), PATH: `${join(run, 'bin')}:/usr/bin:/bin`, NODE_ENV: 'test',
      HYPERNEO_DATA_DIR: data, HYPERNEO_WORKSPACE_PATH: join(run, 'workspace'), LOG_LEVEL: 'warn', HYPERNEO_SPACE: space,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = new Promise<number | null>((settle) => child.once('close', (code) => { exited = true; settle(code); }));
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  let transport: WebSocketClientTransport | null = null;
  try {
    for (const end = Date.now() + 20_000; !/\bPort:\s*\d+/.test(log) && !exited; await Bun.sleep(25)) assert(Date.now() < end, `daemon did not start: ${log.slice(-1500)}`);
    assert(!exited, log.slice(-1500));
    const port = Number(/\bPort:\s*(\d+)/.exec(log)![1]);
    assert(port > 0 && port !== 8399);
    const hub = new MessageHub({ defaultSessionId: 'global', timeout: 8000 });
    transport = new WebSocketClientTransport({
      url: `ws://127.0.0.1:${port}/ws`, autoReconnect: false,
      createSocket: (address) => createLocalSocket(address, join(data, 'local-rpc.credential')),
    });
    hub.registerTransport(transport);
    await transport.initialize();
    await hub.joinChannel('global');
    const { extensions } = await hub.request<{ extensions: { id: string }[] }>('operation.invoke', { name: 'daemon.extensions', input: {} });
    assert.equal(extensions.some(({ id }) => id === 'space'), space === 'on');
    const snapshots = new Map<string, unknown[]>();
    hub.onEvent<{ subscriptionId: string; rows: unknown[] }>('liveQuery.snapshot', (event) => { snapshots.set(event.subscriptionId, event.rows); });
    await use({ hub, feed: async (queryName, params) => {
      const subscriptionId = crypto.randomUUID();
      await hub.request('liveQuery.subscribe', { queryName, params, subscriptionId });
      for (const limit = Date.now() + 10_000; !snapshots.has(subscriptionId); await Bun.sleep(25)) assert(Date.now() < limit, `${queryName} sent no rows`);
      return snapshots.get(subscriptionId)!.map((row) => JSON.stringify(row));
    } });
  } finally {
    await transport?.close();
    child.kill('SIGTERM');
    assert.equal(await done, 0, log.slice(-1500));
  }
  assert.doesNotMatch(log, /no such table|already exists|SqliteError|SQLiteError/i);
}

const send = async (hub: MessageHub, name: string, sessionId: string, content: string) => {
  const { messageId } = await hub.request<{ messageId: string }>('message.send', { sessionId, content, deliveryMode: 'defer' });
  const stored = () => open(name, (db) => db.prepare('SELECT id FROM sdk_messages WHERE sdk_uuid = ?').get(messageId) as { id: string } | null);
  for (const limit = Date.now() + 10_000; !stored(); await Bun.sleep(50)) assert(Date.now() < limit, `"${content}" was not stored`);
  return stored()!.id;
};
const plainSession = async (hub: MessageHub) => (await hub.request<{ sessionId: string }>('session.create', {
  workspacePath: join(run, 'workspace'), config: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off' },
})).sessionId;
const counts = (name: string) => open(name, (db) => db.prepare(
  'SELECT (SELECT COUNT(*) FROM sdk_messages WHERE task_id IS NOT NULL) AS messages, (SELECT COUNT(*) FROM task_message_rows) AS projected').get() as { messages: number; projected: number });
const seedTask = (name: string, withMessages: boolean) => open(name, (db) => {
  const at = new Date().toISOString();
  const existing = db.prepare('SELECT id FROM spaces LIMIT 1').get() as { id: string } | null;
  const spaceId = existing?.id ?? 'old-space';
  if (!existing) db.prepare("INSERT INTO spaces (id, slug, workspace_path, name, created_at, updated_at) VALUES ('old-space', 'old-space', ?, 'Old space', 1, 1)").run(join(run, 'workspace'));
  db.prepare("INSERT INTO space_tasks (id, space_id, task_number, title, status, created_at, updated_at) VALUES ('proof-task', ?, 901, 'Proof task', 'done', 1, 1)").run(spaceId);
  db.prepare(`INSERT INTO sessions (id, title, workspace_path, created_at, last_active_at, status, config, metadata, type, session_context)
    VALUES ('proof-worker', 'Proof worker', ?, ?, ?, 'active', '{"model":"haiku","provider":"anthropic","thinkingLevel":"off"}', '{}', 'worker', ?)`)
    .run(join(run, 'workspace'), at, at, JSON.stringify({ spaceId, taskId: 'proof-task' }));
  if (!withMessages) return;
  for (const [id, body] of [
    ['old-text', { type: 'assistant', uuid: 'old-text', message: { role: 'assistant', content: [{ type: 'text', text: 'old quokka report' }] } }],
    ['old-edit', { type: 'assistant', uuid: 'old-edit', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'edit', name: 'Write', input: { file_path: 'kept.ts', content: 'x' } }] } }],
  ] as const) {
    db.prepare(`INSERT INTO sdk_messages (id, session_id, task_id, message_type, sdk_message, timestamp, sdk_uuid, conversation_turn_index, replacement_metadata_normalized)
      VALUES (?, 'proof-worker', 'proof-task', 'assistant', ?, ?, ?, 1, 1)`).run(id, JSON.stringify(body), at, id);
    db.prepare('INSERT INTO sdk_message_bodies (seq, sdk_message) SELECT seq, sdk_message FROM sdk_messages WHERE id = ?').run(id);
  }
}, false);
const loadRelease = (name: string, fixture: string) => {
  mkdirSync(join(run, name), { recursive: true });
  open(name, (db) => db.exec(readFileSync(join(fixtures, fixture), 'utf8')), false);
};
const shows = async (door: Door, texts: string[], recent = texts) => {
  const seen: Record<string, number> = {};
  for (const [query, params, expected] of [['spaceTaskMessages.byTask', ['proof-task'], texts], ['spaceTaskMessages.byTask.compact', ['proof-task', 100], recent]] as const) {
    const rows = await door.feed(query, [...params]);
    for (const text of expected) assert(rows.some((row) => row.includes(text)), `${query} lost "${text}"`);
    seen[query] = rows.length;
  }
  return seen;
};
const keeps = (before: ReturnType<typeof tableRows>, after: ReturnType<typeof tableRows>, exact: boolean) => {
  for (const [table, { sql, rows }] of Object.entries(before)) {
    assert.equal(after[table]?.sql, sql, `${table} changed`);
    if (exact) assert.deepEqual(after[table].rows, rows, `${table} rows changed`);
    else {
      const keys = (list: string[]) => list.map((row) => table === 'task_message_rows' ? row : JSON.stringify(Object.values(JSON.parse(row))[0]));
      const left = keys(after[table].rows);
      assert.deepEqual(keys(rows).filter((key) => !left.includes(key)), [], `${table} lost rows`);
    }
  }
  return Object.keys(before).length;
};

const evidence: Record<string, unknown> = {};
const proofs: Record<string, () => Promise<void>> = {
  async 'fresh database, Space off, then on'() {
    await daemon('fresh-off', 'off', async ({ hub }) => {
      const sessionId = await plainSession(hub);
      const id = await send(hub, 'fresh-off', sessionId, 'plain message, Space off');
      assert.equal(open('fresh-off', (db) => (db.prepare('SELECT COUNT(*) AS n FROM sdk_messages WHERE id = ?').get(id) as { n: number }).n), 1);
      await hub.request('session.delete', { sessionId });
    });
    assert.deepEqual(projection('fresh-off'), []);
    assert.deepEqual(tableRows('fresh-off'), {});
    await daemon('fresh-off', 'on', async ({ hub }) => {
      await hub.request('space.create', { name: 'Late space', workspacePath: join(run, 'workspace') });
    });
    assert.deepEqual(projection('fresh-off'), PROJECTION);
    seedTask('fresh-off', false);
    await daemon('fresh-off', 'on', async (door) => {
      await send(door.hub, 'fresh-off', 'proof-worker', 'first task message');
      evidence.lateSpaceFeed = await shows(door, ['first task message']);
    });
    assert.deepEqual(counts('fresh-off'), { messages: 1, projected: 1 });
  },
  async 'fresh database, Space on'() {
    await daemon('fresh-on', 'on', async ({ hub }) => {
      await hub.request('space.create', { name: 'New space', workspacePath: join(run, 'workspace') });
      await send(hub, 'fresh-on', await plainSession(hub), 'plain message, Space on');
    });
    assert.deepEqual(projection('fresh-on'), PROJECTION);
    assert.deepEqual(spaceTables.filter((table) => !(table in tableRows('fresh-on'))), []);
    assert.deepEqual(counts('fresh-on'), { messages: 0, projected: 0 });
    seedTask('fresh-on', false);
    await daemon('fresh-on', 'on', async (door) => {
      await send(door.hub, 'fresh-on', 'proof-worker', 'task message, Space on');
      evidence.freshOnFeed = await shows(door, ['task message, Space on']);
    });
    assert.deepEqual(counts('fresh-on'), { messages: 1, projected: 1 });
  },
  async 'v0.77.0 database with Space data, on, off and on again'() {
    loadRelease('old', 'v0.77.0-space.sql');
    seedTask('old', true);
    const released = tableRows('old');
    assert.equal(released.task_message_rows.rows.length, 2);
    await daemon('old', 'on', async (door) => { evidence.upgradedFeed = await shows(door, ['old quokka report', 'kept.ts']); });
    const upgraded = tableRows('old');
    evidence.releasedSpaceTablesKept = keeps(released, upgraded, false);
    assert.deepEqual(projection('old'), PROJECTION);
    await daemon('old', 'off', async ({ hub, feed }) => {
      await assert.rejects(feed('spaceTaskMessages.byTask', ['proof-task']));
      await send(hub, 'old', await plainSession(hub), 'plain message, old database');
    });
    evidence.tablesUntouchedWhileOff = keeps(upgraded, tableRows('old'), true);
    await daemon('old', 'off', async ({ hub }) => {
      await send(hub, 'old', 'proof-worker', 'written while Space was off');
    });
    await daemon('old', 'on', async (door) => {
      evidence.backOnFeed = await shows(door, ['old quokka report', 'kept.ts', 'written while Space was off'], ['kept.ts', 'written while Space was off']);
      await send(door.hub, 'old', 'proof-worker', 'written after Space came back');
      await Bun.sleep(DEBOUNCE_SPACE_TASK_FEEDS_MS + 50);
      evidence.backOnFeedAfterWrite = await shows(door, ['old quokka report', 'kept.ts', 'written while Space was off', 'written after Space came back'], ['kept.ts', 'written after Space came back']);
    });
    keeps(upgraded, tableRows('old'), false);
    const { messages, projected } = counts('old');
    assert.equal(projected, messages);
    evidence.oldTaskMessages = open('old', (db) => db.prepare("SELECT message_type, message_subtype, COUNT(*) AS n FROM sdk_messages WHERE task_id IS NOT NULL GROUP BY 1, 2").all());
    assert(messages >= 4);
  },
  async 'v0.77.0 database that never had Space, off, then on'() {
    loadRelease('old-off', 'v0.77.0.sql');
    await daemon('old-off', 'off', async ({ hub }) => { await send(hub, 'old-off', await plainSession(hub), 'plain message'); });
    await daemon('old-off', 'on', async ({ hub }) => { await hub.request('space.create', { name: 'Late space', workspacePath: join(run, 'workspace') }); });
    seedTask('old-off', false);
    await daemon('old-off', 'on', async (door) => {
      await send(door.hub, 'old-off', 'proof-worker', 'first task message');
      evidence.neverHadSpaceFeed = await shows(door, ['first task message']);
    });
    assert.deepEqual(projection('old-off'), PROJECTION);
  },
};

const results: Record<string, string> = {};
await Promise.all(Object.entries(proofs).map(async ([name, proof]) => {
  results[name] = await proof().then(() => 'pass', (error) => `FAIL: ${String((error as Error).stack ?? error).slice(0, 1500)}`);
  console.log(`${name}: ${results[name]}`);
}));
const pass = Object.values(results).every((result) => result === 'pass');
writeFileSync(join(run, 'evidence/task-rows-space-owned.json'), JSON.stringify({ pass, spaceTables: spaceTables.length, results, ...evidence }, null, 2));
assert(pass);
