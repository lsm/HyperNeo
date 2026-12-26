import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { registerSchemaExtension } from '../../../packages/daemon/src/storage/schema/extensions.ts';
import { createTables, runMigrations } from '../../../packages/daemon/src/storage/schema/index.ts';
import { SPACE_SCHEMA } from '../../../packages/space/src/storage/schema/space-schema.ts';
import { MessageHub, WebSocketClientTransport, type Session } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1) ?? '');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace', 'vetoed', 'unregistered', 'evidence', 'bin']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
const dbPath = join(run, 'data/daemon.db');

const freshTables = () => {
  const db = new Database(':memory:');
  try {
    runMigrations(db, () => {});
    createTables(db);
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((row) => row.name);
  } finally {
    db.close();
  }
};
const spaceTables = () => {
  const daemon = freshTables();
  registerSchemaExtension(SPACE_SCHEMA);
  return freshTables().filter((name) => !daemon.includes(name));
};
const snapshot = (names: string[]) => {
  const db = new Database(dbPath, { readonly: true });
  try {
    return Object.fromEntries(names.map((name) => {
      const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { sql: string } | undefined;
      return [name, table ? { sql: table.sql, rows: (db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n } : null];
    }));
  } finally {
    db.close();
  }
};

const freePort = () => {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  assert.notEqual(port, 8399);
  return port;
};

async function daemon(space: 'on' | null, use: (hub: MessageHub, port: number) => Promise<void>) {
  let log = '';
  let exited = false;
  const port = freePort();
  const child = spawn(process.execPath, [resolve('packages/cli/main.ts'), '--port', String(port), '--host', '127.0.0.1', '--db-path', dbPath], {
    env: {
      HOME: join(run, 'home'), TMPDIR: join(run, 'tmp'), PATH: `${join(run, 'bin')}:/usr/bin:/bin`, NODE_ENV: 'test',
      HYPERNEO_DATA_DIR: join(run, 'data'),
      HYPERNEO_WORKSPACE_PATH: join(run, 'workspace'), LOG_LEVEL: 'warn', ...(space ? { HYPERNEO_SPACE: space } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = new Promise<number | null>((settle) => child.once('close', (code) => { exited = true; settle(code); }));
  child.stdout.on('data', (data) => { log += data; });
  child.stderr.on('data', (data) => { log += data; });
  const transport = { current: null as WebSocketClientTransport | null };
  try {
    const end = Date.now() + 30_000;
    while (!(await fetch(`http://127.0.0.1:${port}/`).then((response) => response.ok, () => false)) && !exited) {
      assert(Date.now() < end, 'daemon did not start');
      await Bun.sleep(100);
    }
    assert(!exited, log.slice(-1500));
    const hub = new MessageHub({ defaultSessionId: 'global', timeout: 8000 });
    transport.current = new WebSocketClientTransport({
      url: `ws://127.0.0.1:${port}/ws`, autoReconnect: false,
      createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
    });
    hub.registerTransport(transport.current);
    await transport.current.initialize();
    await use(hub, port);
  } finally {
    await transport.current?.close();
    child.kill('SIGTERM');
    assert.equal(await done, 0, log.slice(-1500));
  }
  return log;
}

const storedDefaults = (serverId: string) => {
  const db = new Database(dbPath, { readonly: true });
  try {
    const pick = (json: string | null) => JSON.parse(json ?? '{}').toolSelectionDefaults?.choices[`mcp:${serverId}`]?.selected;
    const spaces = db.prepare('SELECT name, config FROM spaces ORDER BY name').all() as { name: string; config: string | null }[];
    const global = db.prepare('SELECT settings FROM global_settings WHERE id = 1').get() as { settings: string };
    return { global: pick(global.settings), ...Object.fromEntries(spaces.map((space) => [space.name, pick(space.config)])) };
  } finally {
    db.close();
  }
};
const newSessionChoice = async (hub: MessageHub, serverId: string) => {
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', { workspacePath: join(run, 'workspace'), config: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off' } });
  const { session } = await hub.request<{ session: Session }>('session.get', { sessionId });
  return session.config.toolSelection?.choices[`mcp:${serverId}`]?.selected;
};

const seedSpaceWork = () => {
  const db = new Database(dbPath);
  const now = Date.now();
  try {
    const { id: spaceId } = db.prepare("SELECT id FROM spaces WHERE name = 'Old space'").get() as { id: string };
    const session = db.prepare(`INSERT INTO sessions (id, title, workspace_path, created_at, last_active_at, status, config, metadata, type, session_context)
      VALUES (?, 'Old worker', NULL, ?, ?, 'active', '{}', '{}', 'worker', ?)`);
    for (const id of ['old-worker', 'folderless-off', 'folderless-on'])
      session.run(id, new Date(now).toISOString(), new Date(now).toISOString(), JSON.stringify({ spaceId }));
    db.prepare(`INSERT INTO space_tasks (id, space_id, task_number, title, status, created_at, updated_at)
      VALUES ('old-task', ?, 901, 'Old task', 'archived', ?, ?)`).run(spaceId, now, now);
    for (const [id, taskId] of [['plain', null], ['tasked', 'old-task']])
      db.prepare(`INSERT INTO message_search_content (kind, source_id, message_id, session_id, task_id, message_type, title, body, timestamp)
        VALUES ('message', ?, ?, 'old-worker', ?, 'assistant', 'Old worker', 'quokka lantern report', ?)`).run(id, id, taskId, now);
  } finally {
    db.close();
  }
};
const sharedReads = async (hub: MessageHub, sessionId: string) => {
  const { results } = await hub.request<{ results: { sourceId: string }[] }>('message.search', { query: 'quokka lantern' });
  const snapshot = await hub.request<{ resources: { kind: string; total: number }[] }>('operation.invoke', { name: 'daemon.snapshot', input: { limit: 1 } });
  const moved = await hub.request('session.setWorkspace', { sessionId, workspacePath: join(run, 'unregistered'), worktreeMode: 'direct' })
    .then(() => 'moved', (error) => (/is not registered to space/.test(String(error)) ? 'refused: not registered' : String(error)));
  return {
    found: results.map(({ sourceId }) => sourceId).sort(),
    inventory: Object.fromEntries(snapshot.resources.filter(({ kind }) => kind !== 'session').map(({ kind, total }) => [kind, total])),
    unregisteredFolder: moved,
  };
};

const names = spaceTables();
let serverId = '';
assert(names.length > 50);
const evidence: Record<string, unknown> = {};
await daemon('on', async (hub) => {
  const listed = await hub.request<{ extensions: { id: string }[] }>('operation.invoke', { name: 'daemon.extensions', input: {} });
  assert(listed.extensions.some((extension) => extension.id === 'space'));
  const created = await hub.request<{ id: string }>('space.create', { name: 'Old space', workspacePath: join(run, 'workspace') });
  assert(created.id);
  const vetoed = await hub.request<{ id: string }>('space.create', { name: 'Vetoed space', workspacePath: join(run, 'vetoed') });
  const { server } = await hub.request<{ server: { id: string } }>('mcp.registry.create', { name: 'fixture', sourceType: 'stdio', command: 'not-executed', enabled: false });
  serverId = server.id;
  await hub.request('space.mcp.setEnabled', { spaceId: vetoed.id, serverId, enabled: false });
  await hub.request('mcp.registry.setEnabled', { id: serverId, enabled: true });
  assert.equal(await newSessionChoice(hub, serverId), true);
});
seedSpaceWork();
const before = snapshot(names);
assert.equal((before.spaces as { rows: number }).rows, 2);
const defaultsOn = storedDefaults(serverId);
assert.deepEqual(defaultsOn, { global: true, 'Old space': true, 'Vetoed space': false });

const offLog = await daemon(null, async (hub, port) => {
  const listed = await hub.request<{ extensions: { id: string }[] }>('operation.invoke', { name: 'daemon.extensions', input: {} });
  assert(!listed.extensions.some((extension) => extension.id === 'space'), JSON.stringify(listed));
  evidence.extensions = listed.extensions.map((extension) => extension.id);
  const refused = await hub.request('operation.invoke', { name: 'space.list', input: {} }).then(() => false, (error) => String(error));
  assert(refused, 'space.list must not be reachable');
  evidence.spaceListRefused = refused;
  const { OPERATION_NAMES } = await import('../../../packages/shared/src/types/operation-names.ts');
  const reachable: string[] = [];
  for (const name of Object.values(OPERATION_NAMES as Record<string, string>).flat() as string[]) {
    if (!/^(space|goal|workflow|agentMemory|task|schedule|evolution)/.test(name)) continue;
    const reply = await hub.request('operation.invoke', { name, input: {} }).then(() => 'ok', (error) => String(error));
    if (!reply.includes('Unknown operation')) reachable.push(name);
  }
  evidence.operationsReachable = reachable;
  assert.deepEqual(reachable.filter((name) => !/^schedule\.(session|reminder)\./.test(name)), []);
  const reads = await sharedReads(hub, 'folderless-off');
  evidence.sharedReadsOff = reads;
  assert.deepEqual(reads, { found: ['plain', 'tasked'], inventory: {}, unregisteredFolder: 'moved' });
  await hub.request('mcp.registry.setEnabled', { id: serverId, enabled: false });
  assert.equal(await newSessionChoice(hub, serverId), false);
  const directRpc = await hub.request('space.create', { name: 'No', workspacePath: join(run, 'workspace') }).then(() => false, (error) => String(error));
  assert(directRpc, 'space.create must have no handler');
  evidence.spaceCreateRefused = directRpc;
  if (!process.env.VERIFY_BROWSER) { evidence.browser = 'skipped: VERIFY_BROWSER not set'; return; }
  const { chromium } = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
    await page.context().addCookies([{ name: 'hyperneo_device', value: readFileSync(join(run, 'data/local-rpc.credential'), 'utf8'), url: `http://127.0.0.1:${port}` }]);
    const errors: string[] = [];
    const chunks: string[] = [];
    page.on('pageerror', (error: unknown) => errors.push(String(error)));
    page.on('request', (request: { url(): string }) => { if (/\/assets\/(space-web-extension|SpaceIsland)-/.test(request.url())) chunks.push(request.url()); });
    await page.goto(`http://127.0.0.1:${port}/spaces`);
    await page.waitForLoadState('networkidle').catch(() => {});
    await Bun.sleep(1500);
    await page.keyboard.press('Meta+k');
    await Bun.sleep(500);
    await page.keyboard.type('Space');
    await Bun.sleep(500);
    const text = await page.locator('body').innerText();
    assert(text.trim() !== 'Not found', 'the web app must load');
    await page.screenshot({ path: join(run, 'evidence/space-off-web.png') });
    evidence.browser = { errors, chunks, mentionsOldSpace: text.includes('Old space'), spaceCommands: /Space: (View tasks|Configure|Overview)/.test(text), text: text.slice(0, 300) };
    assert.deepEqual(errors, []);
    assert.deepEqual(chunks, []);
    assert(!text.includes('Old space'));
    assert(!/Space: (View tasks|Configure|Overview)/.test(text), 'Space commands must not be offered');
  } finally {
    await browser.close();
  }
});
assert.deepEqual(snapshot(names), before, 'Space tables must stay exactly as they were');
evidence.spaceTablesUnchanged = names.length;
const defaultsOff = storedDefaults(serverId);
assert.deepEqual(defaultsOff, { ...defaultsOn, global: false }, 'only the global default may change with Space off');
assert.doesNotMatch(offLog, /no such table/);
const errorLines = offLog.split('\n').filter((line) => /\b(ERROR|Error:|error:|\[error\])/.test(line));
evidence.errorLines = errorLines.slice(0, 10);
assert.deepEqual(errorLines, []);
await daemon('on', async (hub) => {
  const spaces = await hub.request<{ id: string }[] | { spaces: { id: string }[] }>('operation.invoke', { name: 'space.list', input: {} });
  const list = Array.isArray(spaces) ? spaces : spaces.spaces;
  assert.equal(list.length, 2, 'turning Space back on must find the old rows');
  evidence.spaceBackOnFindsOldRow = true;
  const reads = await sharedReads(hub, 'folderless-on');
  evidence.sharedReadsOn = reads;
  assert.deepEqual(reads.found, ['plain']);
  assert.equal(reads.inventory.space, 2);
  assert.equal(reads.inventory.task, 0);
  assert.equal(reads.unregisteredFolder, 'refused: not registered');
  await hub.request('mcp.registry.setEnabled', { id: serverId, enabled: true });
  await hub.request('mcp.registry.setEnabled', { id: serverId, enabled: false });
  assert.equal(await newSessionChoice(hub, serverId), false);
});
const defaultsBackOn = storedDefaults(serverId);
assert.deepEqual(defaultsBackOn, { global: false, 'Old space': false, 'Vetoed space': false });
evidence.toolDefaults = { on: defaultsOn, off: defaultsOff, backOn: defaultsBackOn };
evidence.pass = true;
writeFileSync(join(run, 'evidence/space-off-old-db.json'), JSON.stringify(evidence, null, 2));
console.log('PASS: Space stays off by default on an old database and leaves its tables alone.');
