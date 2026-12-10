import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { getProjectShortKey } from '../../../packages/daemon/src/lib/worktree-path-utils.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { recordWorkerStarted, recordWorkArchived } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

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
  const session = {
    title: 'Archive proof',
    createdAt: now,
    lastActiveAt: now,
    status: 'active' as const,
    config: { model: 'claude-sonnet-4-5-20250929' as const, maxTokens: 8192, temperature: 1 },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  };
  const plain = join(run, 'plain-session');
  mkdirSync(plain);
  const plainId = crypto.randomUUID();
  await app.db.createSession({ ...session, id: plainId, workspacePath: plain,
    metadata: { ...session.metadata, executionProjectPath: plain } });
  const plainArchive = await archive(plainId);
  const plainStored = await app.db.getSession(plainId);
  const plainRoot = join(run, 'data/projects', getProjectShortKey(plain));
  const plainResult = {
    success: plainArchive.success, status: plainStored?.status,
    receipt: plainArchive.worktree ?? null,
    storedReceipt: plainStored?.metadata.worktreeCleanup ?? null,
    workspaceExists: existsSync(plain), projectRootExists: existsSync(plainRoot),
  };
  const reopened: { id: string; directory: string; key: string }[] = [];
  let marked: { id: string; directory: string } | undefined;
  for (const key of ['clean', 'dirty', 'local-tag', 'active-peer', 'open-card', 'unreachable', 'pr-merged', 'pr-closed', 'pr-open', 'reopened', 'reopened-after-merge']) {
    const id = crypto.randomUUID();
    const tree = await manager.createWorktree({ sessionId: id, repoPath: source });
    assert(tree);
    const directory = tree.worktreePath;
    await app.db.createSession({ ...session, id, workspacePath: directory, worktree: tree });
    if (key.startsWith('reopened')) {
      const ref = { adapter: 'hyperneo', id };
      const raw = app.db.getDatabase();
      recordWorkerStarted(raw, ref, { startedBy: 'proof', machine: hostname(), folder: directory, harness: 'hyperneo' });
      git(source, 'remote', 'set-url', 'origin', join(run, 'unreachable.git'));
      const archived = await archive(id);
      assert.equal(archived.worktree?.removed, false);
      recordWorkArchived(raw, ref, 'Proof archive');
      git(source, 'remote', 'set-url', 'origin', origin);
      const restore = await rpc('rpc:session.unarchive', { sessionId: id });
      assert.equal(restore.success, true, JSON.stringify(restore));
      if (key === 'reopened-after-merge')
        raw.prepare(`INSERT INTO pack_coding_pr_ledger
          (repo, number, title, branch, head, state, state_since, closed_at, owner, read_at)
          VALUES ('synthetic/work', 4, ?, ?, ?, 'merged', 1, 1, ?, 1)`)
          .run(key, tree.branch, git(directory, 'rev-parse', 'HEAD'), JSON.stringify(ref));
      reopened.push({ id, directory, key });
      continue;
    }
    if (key === 'active-peer')
      await app.db.createSession({ ...session, id: crypto.randomUUID(), workspacePath: directory });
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
      const ask = todos.openMatter({ id: 'cleanup-proof', sessionId: `neo:${crypto.randomUUID()}`,
        projectId: null, originMessageId: null, title: 'Review work', request: 'Review work', createdAt: Date.now() });
      todos.addTodo('cleanup-proof-card', ask.id, { title: 'Review', doneWhen: 'Reviewed',
        instruction: `Review the results in ${directory}`, named: null, check: null }, Date.now());
    }
    if (key === 'unreachable') git(source, 'remote', 'set-url', 'origin', join(run, 'unreachable.git'));
    const reply = await archive(id);
    assert.equal(reply.success, true, JSON.stringify(reply));
    evidence[key] = { archive: reply.success, status: (await app.db.getSession(id))?.status, exists: existsSync(directory) };
    assert.equal(reply.worktree?.removed, false, JSON.stringify(reply));
    if (key === 'dirty') {
      assert.equal(reply.worktree?.reason, 'The worktree has uncommitted changes; kept.');
      unlinkSync(join(directory, 'draft.txt'));
      const retry = await archive(id);
      evidence.marked = { exists: existsSync(directory), reason: retry.worktree?.reason };
      assert.match(retry.worktree?.reason, /previously marked/i);
      marked = { id, directory };
    }
    if (key === 'unreachable') {
      assert.match(reply.worktree?.reason, /could not verify/i);
      git(source, 'remote', 'set-url', 'origin', origin);
      const retry = await archive(id);
      evidence.retry = { removed: retry.worktree?.removed, exists: existsSync(directory) };
    }
  }
  assert.deepEqual(evidence, {
    clean: { archive: true, status: 'archived', exists: true },
    dirty: { archive: true, status: 'archived', exists: true },
    marked: { exists: true, reason: 'Previously marked as kept unsaved work; kept.' },
    'local-tag': { archive: true, status: 'archived', exists: true },
    'active-peer': { archive: true, status: 'archived', exists: true },
    'open-card': { archive: true, status: 'archived', exists: true },
    unreachable: { archive: true, status: 'archived', exists: true },
    retry: { removed: false, exists: true },
  });
  const sweep = await rpc('work.cleanup.sweep', {});
  evidence.sweep = sweep;
  const removed = new Set(sweep.removed.map(({ directory }: { directory: string }) => directory));
  assert.equal(removed.has(terminal['pr-merged']), false, JSON.stringify(sweep));
  assert.equal(removed.has(terminal['pr-closed']), false, JSON.stringify(sweep));
  assert.equal(existsSync(terminal['pr-merged']), true);
  assert.equal(existsSync(terminal['pr-closed']), true);
  assert.equal(existsSync(terminal['pr-open']), true);
  const starterCases = [
    { key: 'finder', removed: false, path: '.DS_Store' },
    { key: 'ignored-local-settings', removed: false, path: '.claude/settings.local.json' },
    { key: 'staged-finder', removed: false, path: '.DS_Store' },
    { key: 'open-finder', removed: false, path: '.DS_Store' },
    { key: 'wrangler-pages', removed: false, path: '.wrangler/cache/pages.json' },
    { key: 'wrangler-account', removed: false, path: '.wrangler/cache/wrangler-account.json' },
    { key: 'unqualified-cargo', removed: false, path: 'sdk/rust/target/debug/local' },
    { key: 'unqualified-ts', removed: false, path: 'trader/web/tsconfig.node.tsbuildinfo' },
    { key: 'qualified-ts', removed: false, path: 'trader/web/tsconfig.node.tsbuildinfo' },
  ];
  const starter = [];
  for (const { key, removed, path } of starterCases) {
    if (key === 'qualified-ts') {
      const project = 'trader/web';
      mkdirSync(join(source, project), { recursive: true });
      writeFileSync(join(source, project, 'tsconfig.node.json'), '{}\n');
      writeFileSync(join(source, project, 'package.json'), '{}\n');
      git(source, 'add', '--', project);
      git(source, 'commit', '-qm', 'add tracked project files');
      git(source, 'push', '-q', 'origin', 'dev');
    }
    const id = crypto.randomUUID();
    const tree = await manager.createWorktree({ sessionId: id, repoPath: source });
    assert(tree);
    const directory = tree.worktreePath;
    await app.db.createSession({ ...session, id, workspacePath: directory, worktree: tree });
    if (key === 'ignored-local-settings') {
      writeFileSync(join(source, '.git/info/exclude'), '.claude/settings.local.json\n');
    }
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), 'synthetic local content');
    if (key === 'staged-finder') git(directory, 'add', '--', path);
    const descriptor = key === 'open-finder' ? openSync(join(directory, path), 'r') : undefined;
    const reply = await archive(id).finally(() => {
      if (descriptor !== undefined) closeSync(descriptor);
    });
    assert.equal(reply.success, true, JSON.stringify(reply));
    starter.push({ key, receipt: reply.worktree, exists: existsSync(directory), removed });
  }
  evidence.starter = starter;
  for (const entry of starter) {
    assert.equal(entry.receipt?.removed, entry.removed, JSON.stringify(entry));
    assert.equal(entry.exists, !entry.removed, JSON.stringify(entry));
    if (entry.key === 'ignored-local-settings')
      assert.equal(entry.receipt?.reason, 'Exclusive ownership could not be established; kept.');
  }
  evidence.reopened = await Promise.all(reopened.map(async ({ id, directory, key }) => ({
    key, status: (await app.db.getSession(id))?.status, exists: existsSync(directory),
  })));
  evidence.plain = plainResult;
  assert.deepEqual({ reopened: evidence.reopened, plain: plainResult }, {
    reopened: [
      { key: 'reopened', status: 'active', exists: true },
      { key: 'reopened-after-merge', status: 'active', exists: true },
    ],
    plain: {
      success: true, status: 'archived', receipt: null, storedReceipt: null,
      workspaceExists: true, projectRootExists: false,
    },
  });
  assert(marked);
  git(source, 'worktree', 'remove', marked.directory);
  const missing = await archive(marked.id);
  const remoteCases = [];
  for (const key of ['renamed-remote', 'squash-with-retained-pr-ref']) {
    const id = crypto.randomUUID();
    const tree = await manager.createWorktree({ sessionId: id, repoPath: source });
    assert(tree);
    const directory = tree.worktreePath;
    await app.db.createSession({ ...session, id, workspacePath: directory, worktree: tree });
    writeFileSync(join(directory, `${key}.txt`), key);
    git(directory, 'add', '.');
    git(directory, 'commit', '-qm', key);
    if (key === 'renamed-remote') {
      git(source, 'remote', 'rename', 'origin', 'upstream');
      git(directory, 'push', '-q', 'upstream', 'HEAD:refs/heads/published-worker');
    } else {
      git(directory, 'push', '-q', 'origin', 'HEAD:refs/heads/closed-worker', 'HEAD:refs/pull/5/head');
      git(source, 'merge', '--squash', tree.branch);
      git(source, 'commit', '-qm', 'squashed worker change');
      git(source, 'push', '-q', 'origin', 'dev', ':refs/heads/closed-worker');
    }
    const result = await archive(id);
    remoteCases.push({
      key, removed: result.worktree?.removed, reason: result.worktree?.reason ?? null,
      exists: existsSync(directory), branchKept: !!git(source, 'branch', '--list', tree.branch),
    });
    if (key === 'renamed-remote') git(source, 'remote', 'rename', 'upstream', 'origin');
  }
  evidence.missing = { removed: missing.worktree?.removed, tracked: !!(await app.db.getSession(marked.id))?.worktree };
  evidence.remoteCases = remoteCases;
  assert.deepEqual({ missing: evidence.missing, remoteCases }, {
    missing: { removed: true, tracked: false },
    remoteCases: [
      { key: 'renamed-remote', removed: false, reason: 'Exclusive ownership could not be established; kept.', exists: true, branchKept: true },
      { key: 'squash-with-retained-pr-ref', removed: false, reason: 'Exclusive ownership could not be established; kept.', exists: true, branchKept: true },
    ],
  });
  const ancestorId = crypto.randomUUID();
  const ancestorTree = await manager.createWorktree({ sessionId: ancestorId, repoPath: source });
  assert(ancestorTree);
  const ancestorDirectory = ancestorTree.worktreePath;
  await app.db.createSession({ ...session, id: ancestorId, workspacePath: ancestorDirectory, worktree: ancestorTree });
  git(ancestorDirectory, 'commit', '-q', '--allow-empty', '-m', 'published ancestor');
  git(ancestorDirectory, 'push', '-q', origin, 'HEAD:refs/heads/dev');
  const publisher = join(run, 'publisher');
  git(run, 'clone', '-q', origin, publisher);
  git(publisher, 'config', 'user.name', 'Proof');
  git(publisher, 'config', 'user.email', 'proof@example.com');
  git(publisher, 'commit', '-q', '--allow-empty', '-m', 'advance the remote');
  git(publisher, 'push', '-q', 'origin', 'dev');
  git(source, 'tag', 'local-only-tag');
  git(source, 'update-ref', 'refs/remotes/origin/deleted-upstream', 'HEAD');
  git(source, 'config', 'fetch.prune', 'true');
  git(source, 'config', 'fetch.pruneTags', 'true');
  const trackedRefs = () => git(source, 'for-each-ref', 'refs/remotes/origin', 'refs/tags');
  const beforeRefs = trackedRefs();
  assert.notEqual(git(source, 'rev-parse', 'origin/dev'), git(publisher, 'rev-parse', 'HEAD'));
  const ancestorArchive = await archive(ancestorId);
  evidence.ancestorArchive = {
    removed: ancestorArchive.worktree?.removed,
    checkoutExists: existsSync(ancestorDirectory),
    refsUnchanged: trackedRefs() === beforeRefs,
  };
  assert.deepEqual(evidence.ancestorArchive, { removed: false, checkoutExists: true, refsUnchanged: true });

  const stalledId = crypto.randomUUID();
  const stalledCheckout = await manager.createWorktree({ sessionId: stalledId, repoPath: source });
  assert(stalledCheckout);
  await app.db.createSession({
    ...session,
    id: stalledId,
    workspacePath: stalledCheckout.worktreePath,
    worktree: stalledCheckout,
  });
  let requests = 0;
  const stalled = createServer(() => {
    requests++;
  });
  await new Promise<void>((done) => stalled.listen(0, '127.0.0.1', done));
  const address = stalled.address();
  assert(address && typeof address === 'object');
  git(source, 'remote', 'set-url', 'origin', `http://127.0.0.1:${address.port}/git`);
  const stopStall = setTimeout(() => stalled.closeAllConnections(), 18_000);
  const startedAt = Date.now();
  try {
    const receipt = await archive(stalledId);
    const elapsedMs = Date.now() - startedAt;
    evidence.stalledRemote = {
      elapsedMs,
      requests,
      removed: receipt.worktree?.removed,
      reason: receipt.worktree?.reason,
    };
    assert.equal(receipt.success, true);
    assert.equal(receipt.worktree?.removed, false);
    assert.match(receipt.worktree?.reason, /abort/i);
    assert(requests > 0 && elapsedMs < 16_000, JSON.stringify(evidence.stalledRemote));
    assert(existsSync(stalledCheckout.worktreePath));
    console.log(`PASS: stalled remote returned in ${elapsedMs} ms and kept its checkout.`);
  } finally {
    clearTimeout(stopStall);
    stalled.closeAllConnections();
    stalled.close();
  }
  git(source, 'remote', 'set-url', 'origin', origin);
  git(source, 'fetch', '-q', 'origin', 'dev');
  git(source, 'merge', '--ff-only', 'FETCH_HEAD');
  const github = 'https://github.com/synthetic/work.git';
  git(source, 'config', `url.${origin}.insteadOf`, github);
  const squashResults = [];
  for (const exact of [true, false]) {
    const id = crypto.randomUUID();
    const tree = await manager.createWorktree({ sessionId: id, repoPath: source });
    assert(tree);
    const directory = tree.worktreePath;
    await app.db.createSession({ ...session, id, workspacePath: directory, worktree: tree });
    const file = exact ? 'exact.txt' : 'different.txt';
    writeFileSync(join(directory, file), 'the worker content\n');
    git(directory, 'add', '--', file);
    git(directory, 'commit', '-qm', 'worker change');
    const head = git(directory, 'rev-parse', 'HEAD');
    if (exact) {
      writeFileSync(join(source, 'base-only.txt'), 'base advanced independently\n');
      git(source, 'add', '--', 'base-only.txt');
      git(source, 'commit', '-qm', 'advance base');
    }
    git(source, 'merge', '--squash', tree.branch);
    if (!exact) {
      writeFileSync(join(source, file), 'different landed bytes\n');
      git(source, 'add', '--', file);
    }
    git(source, 'commit', '-qm', 'squash worker change');
    const merge = git(source, 'rev-parse', 'HEAD');
    if (exact) assert.notEqual(git(directory, 'rev-parse', 'HEAD^{tree}'), git(source, 'rev-parse', 'HEAD^{tree}'));
    git(source, 'push', '-q', origin, 'dev');
    git(source, 'remote', 'set-url', 'origin', github);
    writeFileSync(join(run, 'bin', 'gh'), [
      '#!/bin/sh',
      `[ "$*" = 'api --hostname github.com repos/synthetic/work/commits/${head}/pulls' ] || exit 1`,
      `printf '%s\\n' '${JSON.stringify([{
        merged_at: now, merge_commit_sha: merge, head: { sha: head },
        base: { ref: 'dev', repo: { full_name: 'synthetic/work' } },
      }])}'`,
    ].join('\n'), { mode: 0o755 });
    const reply = await archive(id);
    squashResults.push({ exact, reply, exists: existsSync(directory) });
    assert.equal(reply.success, true, JSON.stringify(reply));
    assert.equal(reply.worktree?.removed, false, JSON.stringify(reply));
    assert.equal(existsSync(directory), true);
    assert.equal(git(source, 'rev-parse', tree.branch), head);
  }
  evidence.squash = squashResults;
  console.log('PASS: archive and sweep preserved legacy checkouts, branches, refs and keep markers, including published work and generated files.');

} finally {
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/archived-worktree-cleanup.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
