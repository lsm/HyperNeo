import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const repo = (name: string) => {
  const path = join(run, name);
  mkdirSync(path);
  execFileSync('git', ['-C', path, 'init', '-q', '-b', 'main']);
  return path;
};
const primary = repo('workspace');
const extra = repo('extra');

const app = await createDaemonApp({
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true },
  verbose: false,
});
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
  const space = await hub.request<{ id: string }>('space.create', { name: 'Workshop', workspacePath: primary, seedAgentTemplateKeys: [] });
  const added = await hub.request<{ id: string; path: string }>('space.workspace.add', { spaceId: space.id, path: extra });
  const now = new Date().toISOString();
  await app.db.createSession({
    id: 'synthetic-session', title: 'Synthetic', workspacePath: added.path, createdAt: now, lastActiveAt: now,
    status: 'active', type: 'worker', config: { model: 'haiku', maxTokens: 1, temperature: 0 },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
    context: { spaceId: space.id },
  });
  const remove = () => hub.request('space.workspace.remove', { spaceId: space.id, workspaceId: added.id });
  const refusal = await remove().then(() => 'removed', (error: Error) => error.message);
  assert.match(refusal, /1 active sessions reference it/);
  await app.db.updateSession('synthetic-session', { status: 'archived' });
  const removed = await remove();
  writeFileSync(join(run, 'evidence/space-session-references.json'), JSON.stringify({ pass: true, refusal, removed }, null, 2));
} finally {
  await transport.close();
  await app.cleanup();
}
process.exit(0);
