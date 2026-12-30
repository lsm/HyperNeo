import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { exclusiveWorkerRoot } from '../../../packages/daemon/src/lib/drivers/exclusive-worker-workspace.ts';
import { WORKTREE_MARKED } from '../../../packages/daemon/src/lib/drivers/work-placement.ts';
import { sparseCheckoutId, sparseRecord, workerWorkEnvironment } from '../../../packages/daemon/src/lib/work-locations.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { workCleanupWrites } from '../../../packages/daemon/src/storage/repositories/work-cleanup-worker.ts';
import { claimExclusiveWorkspace, workStartedSessionWrites } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const machine = hostname();
const source = join(run, 'source');
const remote = join(run, 'origin.git');
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd,
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: 'Cleanup Fixture',
    GIT_AUTHOR_EMAIL: 'cleanup@example.invalid',
    GIT_COMMITTER_NAME: 'Cleanup Fixture',
    GIT_COMMITTER_EMAIL: 'cleanup@example.invalid',
  },
});
mkdirSync(source);
git(run, 'init', '-q', '--bare', '-b', 'dev', remote);
git(source, 'init', '-q', '-b', 'dev');
writeFileSync(join(source, '.gitignore'), '/.claude/\n');
git(source, 'add', '--', '.gitignore');
git(source, 'commit', '-qm', 'Publish the fixture');
git(source, 'remote', 'add', 'origin', remote);
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: source }),
    disableGoalProcessing: true,
  },
  verbose: false,
});

async function verifyStickyKeep() {
  const raw = app.db.getDatabase();
  const todos = new NeoAskTodoRepository(raw);
  const bindings = new NeoTodoSessionRepository(raw);
  const startedAt = Date.now() - 2000;
  const matter = todos.openMatter({ id: 'sticky-keep-proof', sessionId: 'proof', projectId: null,
    sourcePlan: null, originMessageId: null, title: 'Retry archive proof', request: 'Recheck old keep', createdAt: startedAt });
  let fetchedOid: string | undefined;
  let fetchedOwner: string | undefined;
  const cases: { tag: string; checkout: string; settings: string; draft: string }[] = [];
  mkdirSync(join(source, 'assets'));
  writeFileSync(join(source, 'assets', 'reference.txt'), 'published content\n');
  git(source, 'add', '--', 'assets/reference.txt');
  git(source, 'commit', '-qm', 'Publish a fixture that can be excluded');
  git(source, 'push', '-q', 'origin', 'dev');
  for (const tag of [
    'generated',
    'empty-settings',
    'empty-sparse',
    'empty-nonsparse-index',
    'empty-fetch-head',
    'empty-other-config',
    'empty-bad-fetch',
    'empty-nonfetch-record',
    'empty-linked-fetch',
    'custom',
    'tracked-clear',
    'linked-empty',
    'untracked',
    'referenced',
  ] as const) {
    const id = crypto.randomUUID();
    const checkout = join(exclusiveWorkerRoot(), id);
    git(source, 'worktree', 'add', '--quiet', '--detach', checkout, 'HEAD');
    if ([
      'empty-sparse',
      'empty-nonsparse-index',
      'empty-fetch-head',
      'empty-other-config',
      'empty-bad-fetch',
      'empty-nonfetch-record',
      'empty-linked-fetch',
    ].includes(tag)) {
      git(checkout, 'sparse-checkout', 'set', '--no-cone', '/*', '!/assets/');
      assert(!existsSync(join(checkout, 'assets')));
      const record = sparseRecord(checkout);
      mkdirSync(dirname(record), { recursive: true });
      writeFileSync(record, `${await sparseCheckoutId(checkout)}\nassets/`);
      const own = git(checkout, 'rev-parse', '--absolute-git-dir').toString().trim();
      if (tag === 'empty-nonsparse-index' || tag === 'empty-other-config') {
        git(checkout, 'config', '--worktree', 'index.sparse', 'false');
      }
      if (tag === 'empty-other-config') git(checkout, 'config', '--worktree', 'core.ignoreCase', 'true');
      if (tag === 'empty-fetch-head') {
        const seed = join(run, 'fetch-only-source');
        mkdirSync(seed);
        git(seed, 'init', '-q', '-b', 'fetch-only');
        writeFileSync(join(seed, 'fetched.txt'), 'published only for the fixture');
        git(seed, 'add', '--', 'fetched.txt');
        git(seed, 'commit', '-qm', 'Fetch-only fixture object');
        git(seed, 'push', '-q', remote, 'HEAD:refs/heads/fetch-only');
        git(checkout, 'fetch', '-q', '--no-tags', remote, 'refs/heads/fetch-only');
        fetchedOid = git(checkout, 'rev-parse', 'FETCH_HEAD').toString().trim();
        git(seed, 'push', '-q', remote, ':refs/heads/fetch-only');
        assert.equal(git(checkout, 'for-each-ref', '--contains', fetchedOid).toString(), '');
        fetchedOwner = id;
      }
      if (tag === 'empty-bad-fetch') writeFileSync(join(own, 'FETCH_HEAD'), 'not-an-object-id\n');
      if (tag === 'empty-nonfetch-record') {
        const head = git(checkout, 'rev-parse', 'HEAD').toString().trim();
        writeFileSync(join(own, 'FETCH_HEAD'), head + '\n');
      }
      if (tag === 'empty-linked-fetch') {
        const head = git(checkout, 'rev-parse', 'HEAD').toString().trim();
        const external = join(run, 'external-fetch-record');
        writeFileSync(external, head + '\t\tfixture\n');
        await fs.link(external, join(own, 'FETCH_HEAD'));
      }
    }
    const settings = join(checkout, '.claude', 'settings.local.json');
    mkdirSync(dirname(settings));
    const linkedSettings = join(run, 'external-empty-settings');
    if (tag === 'tracked-clear') {
      writeFileSync(settings, '{"permissions":{"allow":["tracked baseline"]}}');
      git(checkout, 'add', '-f', '--', '.claude/settings.local.json');
      git(checkout, 'commit', '-qm', 'Publish tracked settings baseline');
      git(checkout, 'push', '-q', 'origin', 'HEAD:refs/heads/tracked-settings');
    }
    if (tag === 'linked-empty') {
      writeFileSync(linkedSettings, '{}');
      await fs.link(linkedSettings, settings);
    }
    const emptySettings = [
      'empty-settings',
      'empty-sparse',
      'empty-nonsparse-index',
      'empty-fetch-head',
      'empty-other-config',
      'empty-bad-fetch',
      'empty-nonfetch-record',
      'empty-linked-fetch',
      'tracked-clear',
      'linked-empty',
    ];
    const customSettings = { env: workerWorkEnvironment(checkout), permissions: { allow: ['custom setting'] } };
    const settingsValue = emptySettings.includes(tag) ? {} : { env: workerWorkEnvironment(checkout) };
    writeFileSync(settings, JSON.stringify(tag === 'custom' ? customSettings : settingsValue));
    const draft = join(checkout, 'draft.txt');
    if (tag === 'untracked') writeFileSync(draft, 'valuable draft\n');
    const owned = await fs.lstat(checkout);
    const now = new Date().toISOString();
    await app.db.createSession({
      id, title: 'Previously kept checkout', workspacePath: checkout, status: 'archived',
      archivedAt: now, createdAt: now, lastActiveAt: now,
      worktree: { worktreePath: checkout, mainRepoPath: source, branch: 'detached', isWorktree: true },
      config: { model: 'claude-sonnet-4-5-20250929', maxTokens: 8192, temperature: 1 },
      metadata: {
        exclusiveWorkspaceReleased: true,
        archivedWorktree: { worktreePath: checkout, mainRepoPath: source, branch: 'detached' },
        worktreeCleanup: { directory: checkout, removed: false, reason: WORKTREE_MARKED },
        messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0,
      },
    });
    claimExclusiveWorkspace(raw, id, checkout, `${owned.dev}:${owned.ino}`);
    const binding = tag === 'empty-sparse' ? 'bound-archived-worker' : undefined;
    const ref = { adapter: 'hyperneo', id } as const;
    if (binding) {
      const todo = todos.addTodo(binding, matter.id, { title: 'Finished exclusive worker',
        doneWhen: 'Delivery is complete', instruction: 'Release', named: null }, startedAt);
      bindings.create(todo.id, { verb: 'start', adapter: 'hyperneo' });
      bindings.recordRef(todo.id, ref);
      todos.updateTodo(todo, { state: 'done', finishedAt: startedAt }, startedAt);
    }
    await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', ref, checkout, {
      startedBy: 'proof', machine, folder: checkout, checkout, harness: 'hyperneo', todoId: binding,
    });
    await app.db.gateway.call(workStartedSessionWrites, 'recordArchived', { adapter: 'hyperneo', id }, 'proof');
    await app.db.gateway.call(workCleanupWrites, 'markGone', `keep:${checkout}`, Date.now());
    if (tag === 'referenced') {
      raw.prepare('INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(crypto.randomUUID(), 'Open checkout', 'general', checkout, now, now, 'active', '{}', '{}');
    }
    cases.push({ tag, checkout, settings, draft });
  }
  const sweep = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep');
  assert(sweep);
  const result = await sweep.execute({}, { source: 'rpc', principal: 'local' }) as {
    removed: { directory: string }[];
    kept: Record<string, string[]>;
  };
  assert.equal(result.removed.length, 5, JSON.stringify(result));
  for (const { tag, checkout, settings, draft } of cases) {
    const removed = result.removed.some((entry) => entry.directory === checkout);
    const reason = Object.entries(result.kept).find(([, paths]) => paths.includes(checkout))?.[0];

    if (['generated', 'empty-settings', 'empty-sparse', 'empty-nonsparse-index', 'empty-fetch-head'].includes(tag)) {
      assert(removed, JSON.stringify({ tag, reason }));
      assert(!existsSync(checkout));
      if (tag !== 'generated' && tag !== 'empty-settings') assert(!existsSync(sparseRecord(checkout)));
      console.log(`PASS: sweep reclaimed the released ${tag} checkout with an old keep marker.`);
    } else {
      assert(!removed && reason, JSON.stringify({ tag, reason }));
      assert(existsSync(checkout));
      if (tag === 'untracked') assert.equal(readFileSync(draft, 'utf8'), 'valuable draft\n');
      if (tag === 'custom') assert.match(readFileSync(settings, 'utf8'), /custom setting/);
      if (tag === 'tracked-clear') {
        assert.match(git(checkout, 'status', '--short').toString(), / M \.claude\/settings\.local\.json/);
        assert.equal(readFileSync(settings, 'utf8'), '{}');
      }
      if (tag === 'linked-empty') {
        assert.equal(readFileSync(settings, 'utf8'), '{}');
        assert.equal((await fs.lstat(settings)).nlink, 2);
      }
      if (tag === 'referenced') assert.match(reason, /references the worktree|live/);
    }
  }
  console.log('PASS: preserved custom and tracked settings, a hard link, an untracked deliverable, and an active checkout.');
  assert(fetchedOid && fetchedOwner);
  assert.equal(git(source, 'rev-parse', `refs/hyperneo/kept/${fetchedOwner}/${fetchedOid}`).toString().trim(), fetchedOid);
  git(source, 'cat-file', '-e', `${fetchedOid}^{commit}`);
  console.log('PASS: pinned fetch-only history and kept unexpected sparse settings and malformed fetch metadata.');
  git(source, 'push', '-q', remote, fetchedOid + ':refs/heads/published-fetch');
  assert.equal(git(source, 'ls-remote', remote, 'refs/heads/published-fetch').toString().split('	')[0], fetchedOid);
  await sweep.execute({}, { source: 'rpc', principal: 'local' });
  const retainedRef = 'refs/hyperneo/kept/' + fetchedOwner + '/' + fetchedOid;
  assert.equal(git(source, 'for-each-ref', '--format=%(refname)', retainedRef).toString(), '');
  git(source, 'cat-file', '-e', fetchedOid + '^{commit}');
  console.log('PASS: removed the temporary history ref after the fetched commit was published.');


}

try {
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  await verifyStickyKeep();
} finally {
  await app.cleanup();
}
