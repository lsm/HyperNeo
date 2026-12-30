import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { exclusiveWorkerRoot } from '../../../packages/daemon/src/lib/drivers/exclusive-worker-workspace.ts';
import { outputs, prepareWorkerOutputs } from '../../../packages/daemon/src/lib/work-cleanup/output-ownership.ts';
import { setOutputSessionCheck } from '../../../packages/daemon/src/lib/work-cleanup/outputs.ts';
import { claimExclusiveWorkspace, workStartedSessionWrites } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.HYPERNEO_WORKER_ROOT, join(run, 'workers'));
mkdirSync(join(run, 'workers'));
const source = join(run, 'source');
const origin = join(run, 'origin.git');
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, env: {
    ...process.env,
    GIT_AUTHOR_NAME: 'Cleanup Fixture', GIT_AUTHOR_EMAIL: 'cleanup@example.invalid',
    GIT_COMMITTER_NAME: 'Cleanup Fixture', GIT_COMMITTER_EMAIL: 'cleanup@example.invalid',
  },
});
mkdirSync(source);
git(run, 'init', '-q', '--bare', '-b', 'dev', origin);
git(source, 'init', '-q', '-b', 'dev');
writeFileSync(join(source, 'published.txt'), 'published\n');
git(source, 'add', '--', 'published.txt');
git(source, 'commit', '-qm', 'Publish fixture');
git(source, 'remote', 'add', 'origin', origin);
git(source, 'push', '-q', 'origin', 'dev');

const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableGoalProcessing: true },
  verbose: false,
});
try {
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  const archivedAt = new Date().toISOString();
  const session = async (id: string, folder: string, archivedWorktree = false) => {
    const ref = { adapter: 'hyperneo', id } as const;
    const worktree = { worktreePath: folder, mainRepoPath: source, branch: 'detached' };
    await app.db.createSession({
      id, title: id, workspacePath: folder, createdAt: archivedAt, lastActiveAt: archivedAt,
      status: 'archived', archivedAt, config: { model: 'fixture', maxTokens: 8192, temperature: 1 },
      ...(archivedWorktree ? { worktree: { ...worktree, isWorktree: true } } : {}),
      metadata: {
        workerResourcesReleasedAt: archivedAt,
        ...(archivedWorktree ? {
          exclusiveWorkspaceReleased: true, archivedWorktree: worktree,
          worktreeCleanup: { directory: folder, removed: false, reason: 'This checkout will be retried.' },
        } : {}),
        messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0,
      },
    });
    if (archivedWorktree) {
      const info = lstatSync(folder);
      claimExclusiveWorkspace(app.db.getDatabase(), id, folder, `${info.dev}:${info.ino}`);
    }
    await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', ref, folder, {
      startedBy: 'proof', machine: hostname(), folder, checkout: archivedWorktree ? folder : undefined,
      harness: 'hyperneo',
    });
    await app.db.gateway.call(workStartedSessionWrites, 'recordArchived', ref, 'proof');
  };
  const id = crypto.randomUUID();
  const checkout = join(exclusiveWorkerRoot(), id);
  git(source, 'worktree', 'add', '-q', '--detach', checkout, 'HEAD');
  await session(id, checkout, true);
  const outputPaths: string[] = [];
  for (const outputId of ['a-delayed-output', 'b-eligible-output']) {
    const folder = join(run, outputId);
    mkdirSync(folder);
    await session(outputId, folder);
    await prepareWorkerOutputs(folder);
    const [builds, scratch] = outputs(folder);
    writeFileSync(join(builds, 'compiler.o'), 'synthetic compiled object');
    writeFileSync(join(scratch, 'evidence.txt'), 'keep this evidence');
    outputPaths.push(builds);
  }
  const [delayed, sibling] = outputPaths;
  let checkoutPresentAtFirstOutputCheck: boolean | undefined;
  let checkpointRecordedCheckout: boolean | undefined;
  setOutputSessionCheck(app.db, async (path) => {
    if (path === delayed) {
      checkoutPresentAtFirstOutputCheck ??= existsSync(checkout);
      const checkpoint = JSON.parse(readFileSync(join(run, 'data/work/sweep-progress.json'), 'utf8'));
      checkpointRecordedCheckout ??= checkpoint.digest.removed.some(
        (row: { directory: string }) => row.directory === checkout
      );
      await new Promise<boolean>(() => {});
    }
    return false;
  });
  const operation = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep');
  assert(operation);
  const outcome = await operation.execute({}, { source: 'rpc', principal: 'local' });
  assert.equal(checkoutPresentAtFirstOutputCheck, false, 'An unrelated slow output delayed worktree reclamation.');
  assert.equal(checkpointRecordedCheckout, true, 'The completed checkout release was not checkpointed.');
  assert(!existsSync(checkout) && outcome.removed.some(({ directory }) => directory === checkout));
  assert.equal(readFileSync(join(delayed, 'compiler.o'), 'utf8'), 'synthetic compiled object');
  assert(!existsSync(sibling));
  assert.equal(outcome.outputs.session_timeout.length, 1);
  for (const outputId of ['a-delayed-output', 'b-eligible-output']) {
    assert(existsSync(join(outputs(join(run, outputId))[1], 'evidence.txt')));
  }
  console.log('PASS: reclaimed one archived worktree before the unrelated output timeout, then removed the sibling output and kept both evidence files.');
} finally {
  await app.cleanup();
}
