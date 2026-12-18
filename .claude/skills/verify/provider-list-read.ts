import type { Provider } from '../../../packages/shared/src/provider/index.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const name of ['home', 'workspace', 'evidence']) mkdirSync(join(run, name), { recursive: true });
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: InstanceType<typeof WebSocketClientTransport> | undefined;
try {
  app = await createDaemonApp({ config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }),
    disableWorktrees: true, disableGoalProcessing: true,
  }, verbose: false });
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false });
  hub.registerTransport(transport);
  await transport.initialize();
  const raw = app.db.getDatabase();
  raw.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
    INSERT INTO providers (id, provider_id, display_name, kind, auth_type, is_enabled, sort_order, created_at, updated_at)
    SELECT 'fixture-'||i, 'synthetic-'||i, 'Provider '||i, 'built_in', 'none', 0, i%2, i, i FROM n`).run();
  const prepare = raw.prepare;
  let mainReads = 0;
  let providerReads = 0;
  raw.prepare = function (sql, options) {
    if (/FROM providers ORDER BY/i.test(sql)) mainReads++;
    if (/FROM providers WHERE id =/i.test(sql)) providerReads++;
    return prepare.call(this, sql, options);
  };
  try {
    type Entry = { id: string; available: boolean; isEnabled: boolean };
    const start = performance.now();
    const { providers } = await hub.request<{ providers: Entry[] }>('providers.list', { forSettings: true });
    const listMs = performance.now() - start;
    const fixtures = providers.filter(row => row.id.startsWith('fixture-'));
    assert.equal(fixtures.length, 10000);
    assert.equal(fixtures[0].id, 'fixture-2');
    assert.equal(fixtures[5000].id, 'fixture-1');
    assert(fixtures.every(row => row.available === false && row.isEnabled === false));
    console.log(JSON.stringify({ count: fixtures.length, listMs, mainReads }));
    assert.equal(mainReads, 0);
    const { getProviderRegistry } = await import('../../../packages/daemon/src/lib/providers/registry.ts');
    getProviderRegistry().register({
      id: 'synthetic-9999',
      listRemoteModels: async () => [{ id: 'fixture-model' }],
    } as unknown as Provider);
    const modelStart = performance.now();
    const models = await hub.request('providers.listRemoteModels', { id: 'fixture-9999' });
    const modelMs = performance.now() - modelStart;
    assert.deepEqual(models, { models: [{ id: 'fixture-model', name: 'fixture-model', provider: 'synthetic-9999' }] });
    console.log(JSON.stringify({ modelMs, providerReads }));
    assert.equal(providerReads, 0);
  } finally {
    raw.prepare = prepare;
  }
} finally {
  await transport?.close();
  await app?.cleanup();
}
