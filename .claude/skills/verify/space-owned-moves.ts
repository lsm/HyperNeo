import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const run = resolve(process.argv[2]);
const on = process.env.HYPERNEO_SPACE === 'on';
assert(['on', 'off'].includes(process.env.HYPERNEO_SPACE ?? ''));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const dir of ['workspace', 'second', 'evidence', 'bin']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const identity = { GIT_AUTHOR_NAME: 'Proof', GIT_AUTHOR_EMAIL: 'proof@example.com', GIT_COMMITTER_NAME: 'Proof', GIT_COMMITTER_EMAIL: 'proof@example.com' };
for (const dir of ['workspace', 'second']) {
  const git = (...args: string[]) => execFileSync('git', ['-C', join(run, dir), ...args], { env: { ...process.env, ...identity } });
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'Synthetic');
}

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { createLocalSocket } = await import('../../../packages/daemon/src/lib/pairing/local-credential.ts');
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');

const evidence: Record<string, unknown> = { space: on ? 'on' : 'off' };
const app = await createDaemonApp({
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }), disableWorktrees: true },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
try {
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.joinChannel('global');
  const invoke = <T>(name: string, input: unknown) => hub.request<T>('operation.invoke', { name, input });
  const events: string[] = [];
  hub.onEvent<{ taskId: string }>('space.task.created', ({ taskId }) => void events.push(taskId));

  await hub.request('providers.create', { params: { providerId: 'anthropic', displayName: 'Synthetic only', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 }, credentials: { apiKey: 'synthetic-never-sent' } });
  const config = { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off' };

  if (on) {
    const space = await hub.request<{ id: string }>('space.create', { name: 'Workshop', workspacePath: join(run, 'workspace') });
    const task = await invoke<{ id: string }>('task.create', { spaceId: space.id, title: 'First', description: 'Synthetic' });
    await invoke('task.update', { taskId: task.id, title: 'Renamed' });
    const read = await invoke<{ title: string }>('task.get', { taskId: task.id });
    assert.equal(read.title, 'Renamed', JSON.stringify(read));
    evidence.task = read.title;

    const second = await hub.request<{ id: string; path: string }>('space.workspace.add', { spaceId: space.id, path: join(run, 'second') });
    const { sessionId } = await hub.request<{ sessionId: string }>('session.create', { workspacePath: join(run, 'second'), title: 'Holds the folder', config });
    db.prepare("UPDATE sessions SET session_context = json_set(COALESCE(session_context, '{}'), '$.spaceId', ?) WHERE id = ?").run(space.id, sessionId);
    const remove = () => hub.request('space.workspace.remove', { spaceId: space.id, workspaceId: second.id });
    evidence.refusal = await remove().then(() => assert.fail('removal was accepted'), (error) => String((error as Error).message));
    assert.match(evidence.refusal as string, /while 1 active sessions reference it/);
    await hub.request('session.archive', { sessionId, confirmed: true });
    assert.deepEqual(await remove(), { success: true });
    evidence.removedAfterArchive = true;
  } else {
    await assert.rejects(hub.request('space.workspace.remove', { spaceId: 'none', workspaceId: 'none' }), /No handler/);
    await assert.rejects(invoke('task.update', { taskId: 'none', title: 'x' }), /Unknown operation/);
    const { sessionId } = await hub.request<{ sessionId: string }>('session.create', { workspacePath: join(run, 'workspace'), title: 'Plain', config });
    assert(sessionId);
    assert.deepEqual(events, []);
  }
  evidence.pass = true;
  console.log(`PASS: Space task writes and folder removal work from the Space package (${evidence.space})`);
} finally {
  writeFileSync(join(run, 'evidence/space-owned-moves.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
}
