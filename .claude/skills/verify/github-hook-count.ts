process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

import { ExternalEventExtensionManager } from '../../../packages/daemon/src/lib/external-events/extension-manager.ts';
import { ExternalEventExtensionConfigStore } from '../../../packages/daemon/src/lib/external-events/extension-config-store.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\n: > "$HOME/gh-called"\nexit 1\n', { mode: 0o700 });
const workspacePath = join(run, 'workspace');
mkdirSync(workspacePath);
const register = ExternalEventExtensionManager.prototype.register;
let clears = 0;
let requests = 0;
ExternalEventExtensionManager.prototype.register = function(extension) {
  if (extension.sourceId === 'github') {
    Object.assign(extension, {
      credentialStore: { get: async () => undefined, delete: async () => { clears++; } },
      githubToken: undefined,
    });
    assert('options' in extension && extension.options);
    Object.assign(extension.options, {
      fetchImpl: async () => {
        requests++;
        throw new Error('Unexpected external request');
      },
    });
  }
  return register.call(this, extension);
};
const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
ExternalEventExtensionManager.prototype.register = register;
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
try {
  await app.jobProcessor.stop();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  const { id } = await hub.request<{ id: string }>('space.create', { name: 'Workshop', workspacePath });
  assert(id);
  const db = app.db.getDatabase();
  await new ExternalEventExtensionConfigStore(db).setGlobalConfig('github', {
    source: 'github', globallyEnabled: true,
    capabilities: { rpcConfig: true, polling: false, webhooks: false },
  });
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20002)
    INSERT INTO space_github_watched_repos
      (id, space_id, owner, repo, webhook_auto_registered, webhook_remote_id, created_at, updated_at)
    SELECT 'watch-'||i, ?, 'example', 'repo-'||i, i != 1, NULLIF(i,2), i, i FROM n`).run(id);
  const prepare = db.prepare;
  let mainHookReads = 0;
  db.prepare = function(sql, options) {
    if (/COUNT\(\*\).*webhook_auto_registered = 1/is.test(sql)) mainHookReads++;
    return prepare.call(this, sql, options);
  };
  const start = performance.now();
  try {
    const status = await hub.request<{ autoRegisteredHookCount: number; source: string; configured: boolean }>(
      'space.github.getTokenStatus', {}
    );
    assert.equal(status.autoRegisteredHookCount, 20000);
    assert.deepEqual(await hub.request('space.github.clearToken', {}), {
      success: true, autoRegisteredHookCount: 20000,
    });
    assert.equal(clears, 1);
    assert.equal(existsSync(join(run, 'home/gh-called')), false, 'Unexpected GitHub CLI call');
    assert.equal(requests, 0);
    assert.equal(status.source, 'none');
    assert.equal(status.configured, false);
  } finally {
    db.prepare = prepare;
  }
  console.log(JSON.stringify({hookMs: performance.now() - start, mainHookReads}));
  assert.equal(mainHookReads, 0);
} finally {
  await transport.close();
  await app.cleanup();
}
