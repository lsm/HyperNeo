import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { observeSlowFile } from './slow-file.ts';

const [scenario, run] = process.argv.slice(2);
assert(scenario === 'presence' || scenario === 'canonical' || scenario === 'missing');
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
process.env.TEST_WORKTREE_BASE_DIR = join(run, 'worktrees');

const repo = join(run, 'repo');
mkdirSync(repo);
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
git(repo, 'init', '-q', '-b', 'dev');
git(repo, 'config', 'user.name', 'Synthetic');
git(repo, 'config', 'user.email', 'synthetic@example.invalid');
writeFileSync(join(repo, 'tracked.txt'), 'Committed fixture');
git(repo, 'add', 'tracked.txt');
git(repo, 'commit', '-qm', 'Fixture base');

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db') }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(data, 'local-rpc.credential')),
});
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();

  const sessionId = crypto.randomUUID();
  const savedPath = join(run, 'saved-worktree');
  const missing = scenario === 'missing';
  const manager = app.sessionManager.getWorktreeManager();
  const created = missing ? null : await manager.createWorktree({ sessionId, repoPath: repo });
  if (!missing) {
    assert(created);
    symlinkSync(created.worktreePath, savedPath);
    writeFileSync(join(savedPath, 'unsaved.txt'), 'Unsaved fixture');
  }
  const branch = created?.branch ?? 'session/removed';
  const before = git(repo, 'worktree', 'list', '--porcelain');
  const timestamp = new Date().toISOString();
  await app.db.createSession({
    id: sessionId,
    title: 'Archived checkout fixture',
    workspacePath: repo,
    createdAt: timestamp,
    lastActiveAt: timestamp,
    status: 'archived',
    archivedAt: timestamp,
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
      archivedWorktree: { worktreePath: savedPath, mainRepoPath: repo, branch },
    },
  });

  await observeSlowFile(run, savedPath, scenario === 'canonical' ? 'realpath' : 'access', async () => {
    const reply = await hub.request('session.unarchive', { sessionId });
    assert.deepEqual(reply, missing ? { success: true, worktreeBaseBranch: 'dev' } : { success: true });
    const restored = app.db.getSession(sessionId);
    assert.equal(restored?.status, 'active');
    assert(restored?.worktree);
    const path = restored.worktree.worktreePath;
    if (missing) {
      assert.notEqual(path, savedPath);
      assert.equal(git(path, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'dev'));
      assert.equal(readFileSync(join(path, 'tracked.txt'), 'utf8'), 'Committed fixture');
      assert.equal((await manager.listWorktrees(repo)).length, 2);
    } else {
      assert.equal(path, savedPath);
      assert.equal(restored.worktree.branch, branch);
      assert.equal(readFileSync(join(path, 'unsaved.txt'), 'utf8'), 'Unsaved fixture');
      assert.equal(git(repo, 'worktree', 'list', '--porcelain'), before);
    }
  });
  assert.equal((await hub.request<{ status: string }>('system.health', {})).status, 'ok');
  console.log(`PASS: ${scenario} through session.unarchive`);
} finally {
  await transport.close();
  await app.cleanup();
}
