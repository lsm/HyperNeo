import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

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
  const rpc = async (method: string, params: object) => {
    const child = Bun.spawn([
      process.execPath, join(import.meta.dir, 'rpc.ts'), method, JSON.stringify(params),
    ], { env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit' });
    const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    assert.equal(exitCode, 0, output);
    return JSON.parse(output).reply;
  };
  const archive = (sessionId: string) => rpc('rpc:session.archive', { sessionId, confirmed: true });
  const terminal: Record<string, string> = {};
  for (const key of ['clean', 'dirty', 'local-tag', 'active-peer', 'open-card', 'unreachable', 'pr-merged', 'pr-closed', 'pr-open']) {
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
    if (key.startsWith('pr-')) {
      const ref = { adapter: 'hyperneo', id };
      const state = key === 'pr-open' ? 'waiting_review' : key.slice(3);
      const raw = app.db.getDatabase();
      recordWorkerStarted(raw, ref, { startedBy: 'proof', machine: hostname(), folder: directory, harness: 'hyperneo' });
      raw.prepare(`INSERT INTO pack_coding_pr_ledger
        (repo, number, title, branch, head, state, state_since, closed_at, owner, read_at)
        VALUES ('synthetic/work', ?, ?, ?, ?, ?, 1, ?, ?, 1)`)
        .run(Object.keys(terminal).length + 1, key, tree.branch, git(directory, 'rev-parse', 'HEAD'),
          state, key === 'pr-open' ? null : 1, JSON.stringify(ref));
      terminal[key] = directory;
      continue;
    }
    if (key === 'open-card') {
      const todos = new NeoAskTodoRepository(app.db.getDatabase());
      const ask = todos.openAsk({ id: 'cleanup-proof', sessionId: `neo:${crypto.randomUUID()}`,
        projectId: null, originMessageId: null, title: 'Review work', request: 'Review work', createdAt: Date.now() });
      todos.addTodo('cleanup-proof-card', ask.id, { title: 'Review', doneWhen: 'Reviewed',
        instruction: `Review the results in ${directory}`, named: null, check: null }, Date.now());
    }
    if (key === 'unreachable') git(source, 'remote', 'rename', 'origin', 'unreachable');
    const reply = await archive(id);
    assert.equal(reply.success, true, JSON.stringify(reply));
    evidence[key] = { archive: reply.success, status: (await app.db.getSession(id))?.status, exists: existsSync(directory) };
    assert.equal(reply.worktree?.removed, key === 'clean');
    if (key === 'dirty') {
      unlinkSync(join(directory, 'draft.txt'));
      const retry = await archive(id);
      evidence.marked = { exists: existsSync(directory), reason: retry.worktree?.reason };
      assert.match(retry.worktree?.reason, /previously marked/i);
    }
    if (key === 'unreachable') {
      assert.match(reply.worktree?.reason, /could not verify/i);
      git(source, 'remote', 'rename', 'unreachable', 'origin');
      const retry = await archive(id);
      evidence.retry = { removed: retry.worktree?.removed, exists: existsSync(directory) };
    }
  }
  assert.deepEqual(evidence, {
    clean: { archive: true, status: 'archived', exists: false },
    dirty: { archive: true, status: 'archived', exists: true },
    marked: { exists: true, reason: 'Previously marked as kept unsaved work; kept.' },
    'local-tag': { archive: true, status: 'archived', exists: true },
    'active-peer': { archive: true, status: 'archived', exists: true },
    'open-card': { archive: true, status: 'archived', exists: true },
    unreachable: { archive: true, status: 'archived', exists: true },
    retry: { removed: true, exists: false },
  });
  const sweep = await rpc('work.cleanup.sweep', {});
  evidence.sweep = sweep;
  const removed = new Set(sweep.removed.map(({ directory }: { directory: string }) => directory));
  assert.equal(removed.has(terminal['pr-merged']), true, JSON.stringify(sweep));
  assert.equal(removed.has(terminal['pr-closed']), true, JSON.stringify(sweep));
  assert.equal(existsSync(terminal['pr-merged']), false);
  assert.equal(existsSync(terminal['pr-closed']), false);
  assert.equal(existsSync(terminal['pr-open']), true);
  console.log('PASS: four published worktrees removed across archive, retry, merge and close. Five protected worktrees remain.');

} finally {
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/archived-worktree-cleanup.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
