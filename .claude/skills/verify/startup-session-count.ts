import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const sessions = 8_000;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_TEST_OWN_PROCESSES = '1';
mkdirSync(join(run, 'data'), { recursive: true });
const dbPath = join(run, 'data/daemon.db');
const boot = () =>
  createDaemonApp({
    config: {
      ...getConfig({ host: '127.0.0.1', port: 0, dbPath }),
      disableGoalProcessing: true,
    },
    verbose: false,
  });

await (await boot()).cleanup();
const types = ['worker', 'general', 'room_chat', 'space_chat'];
const contexts = [null, '{}', 'not-json', '{"roomId":"r"}', '{"spaceId":"s"}', '{"roomId":null}'];
const seed = new Database(dbPath);
seed.transaction(() => {
  const insert = seed.prepare(
    `INSERT INTO sessions (id, title, workspace_path, created_at, last_active_at, status, config, metadata, type, session_context)
     VALUES (?, 'Synthetic', '/synthetic', '2026-01-01', '2026-01-01', ?, ?, '{}', ?, ?)`
  );
  const config = JSON.stringify({ systemPrompt: 'x'.repeat(40_000) });
  for (let n = 0; n < sessions; n++)
    insert.run(
      `synthetic-${n}`,
      n % 3 ? 'archived' : 'active',
      config,
      types[n % types.length],
      contexts[n % contexts.length]
    );
})();
let total = 0;
let archived = 0;
for (let n = 0; n < sessions; n++) {
  if (n % types.length > 1 || [3, 4].includes(n % contexts.length)) continue;
  total++;
  if (n % 3) archived++;
}
seed.exec('UPDATE session_counters SET total_count = 1, archived_count = 1');
seed.close();

const exec = Database.prototype.exec;
let countMs = 0;
Database.prototype.exec = function (this: Database, sql: string) {
  const started = performance.now();
  const result = exec.call(this, sql);
  if (/^\s*UPDATE session_counters/.test(sql)) countMs += performance.now() - started;
  return result;
} as typeof exec;
const app = await boot();
Database.prototype.exec = exec;
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
try {
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  assert.equal((await hub.request<{ status: string }>('system.health', {})).status, 'ok');
  const counted = app.db
    .getDatabase()
    .prepare('SELECT total_count AS total, archived_count AS archived FROM session_counters')
    .get();
  console.log(JSON.stringify({ sessions, countMs: Math.round(countMs * 10) / 10, counted }));
  assert.deepEqual({ ...(counted as object) }, { total, archived });
  assert.ok(countMs > 0, 'the start should have recounted the sessions');
  assert.ok(countMs < 25, `counting the sessions took ${Math.round(countMs)} ms of the start`);
} finally {
  await transport.close();
  await app.cleanup();
}
process.exit(0);
