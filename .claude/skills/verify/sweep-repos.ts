import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { writeFileSync, readFileSync } from 'node:fs';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const calls = join(run, 'calls');
writeFileSync(calls, '');
writeFileSync(
  join(run, 'bin/gh'),
  `#!/bin/sh
echo "$*" >> "${calls}"
exit 1
`,
  { mode: 0o755 }
);
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
await app.jobProcessor.stop();
const service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
const hub = new MessageHub({ defaultSessionId: 'global' });
hub.registerTransport(transport);
try {
  assert.notEqual(app.server.port, 8399);
  await transport.initialize();
  const db = app.db.getDatabase();
  db.exec(`INSERT INTO neo_concerns(id,title,summary,context,revision,created_at,updated_at)
    VALUES ('synthetic','Project','','',1,1,1);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<400000)
    INSERT INTO neo_project_workspaces(alias,project_id)
    SELECT 'repo:Synthetic/Chosen'||char(0)||i,'synthetic' FROM n;`);
  const pack = service.pack('coding')!;
  let direct = 0;
  const prepare = db.prepare.bind(db);
  db.prepare = new Proxy(prepare, {
    apply(target, receiver, args) {
      if (String(args[0]).includes('SELECT DISTINCT lower(CASE WHEN alias')) direct++;
      return Reflect.apply(target, receiver, args);
    },
  });
  const measure = async (mode: string) => {
    writeFileSync(calls, '');
    const start = performance.now();
    const sweep = pack.sweep!(Date.now());
    const health = await hub.request<{ status: string }>('system.health', {});
    const healthMs = performance.now() - start;
    assert.equal(health.status, 'ok');
    await sweep;
    const observed = readFileSync(calls, 'utf8').toLowerCase();
    const chosen = observed.includes('chosen');
    console.log(
      JSON.stringify({
        mode,
        direct,
        healthMs,
        elapsedMs: performance.now() - start,
        chosen,
        calls: observed.split('\n').length - 1,
      })
    );
    assert.equal(chosen, mode === 'fallback');
    return healthMs;
  };
  await measure('empty');
  db.exec("DELETE FROM neo_pack_preferences WHERE pack='coding' AND key='watchedRepos'");
  const elapsed = await measure('fallback');
  assert.equal(direct, 0);
  assert(elapsed < 250);
} finally {
  await transport.close();
  await service.dispose();
  await app.cleanup();
}
