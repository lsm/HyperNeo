import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));

const source = join(run, 'source');
const origin = join(run, 'origin.git');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
mkdirSync(source);
git(run, 'init', '-q', '--bare', '-b', 'dev', origin);
git(source, 'init', '-q', '-b', 'dev');
git(source, 'config', 'user.name', 'Proof');
git(source, 'config', 'user.email', 'proof@example.com');
git(source, 'commit', '-q', '--allow-empty', '-m', 'published');
git(source, 'remote', 'add', 'origin', origin);
git(source, 'push', '-qu', 'origin', 'dev');

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'home') }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
const evidence: Record<string, unknown> = {};
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const manager = app.sessionManager.getWorktreeManager();
  const now = new Date().toISOString();
  for (const key of ['clean', 'dirty', 'local-tag', 'active-peer']) {
    const id = crypto.randomUUID();
    const tree = await manager.createWorktree({ sessionId: id, repoPath: source });
    assert(tree);
    const directory = tree.worktreePath;
    const session = {
      title: 'Archive ' + key,
      workspacePath: directory,
      createdAt: now,
      lastActiveAt: now,
      status: 'active' as const,
      config: { model: 'claude-sonnet-4-5-20250929' as const, maxTokens: 8192, temperature: 1 },
      metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
    };
    await app.db.createSession({ ...session, id, worktree: tree });
    if (key === 'active-peer')
      await app.db.createSession({ ...session, id: crypto.randomUUID() });
    if (key === 'dirty') writeFileSync(join(directory, 'draft.txt'), 'preserve this draft');
    if (key === 'local-tag') {
      git(directory, 'commit', '-q', '--allow-empty', '-m', 'local only');
      git(directory, 'tag', 'local-only');
    }
    const child = Bun.spawn([
      process.execPath, join(import.meta.dir, 'rpc.ts'), 'rpc:session.archive',
      JSON.stringify({ sessionId: id, confirmed: true }),
    ], { env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit' });
    const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    assert.equal(exitCode, 0, output);
    const { reply } = JSON.parse(output);
    assert.equal(reply.success, true, output);
    evidence[key] = { archive: reply.success, status: (await app.db.getSession(id))?.status, exists: existsSync(directory) };
  }
  assert.deepEqual(evidence, {
    clean: { archive: true, status: 'archived', exists: false },
    dirty: { archive: true, status: 'archived', exists: true },
    'local-tag': { archive: true, status: 'archived', exists: true },
    'active-peer': { archive: true, status: 'archived', exists: true },
  });
  console.log('PASS: one clean published worktree removed, three protected worktrees retained after session.archive.');
} finally {
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/archived-worktree-cleanup.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
