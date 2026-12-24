import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { WorktreeManager } from '../../../../src/lib/worktree-manager.ts';

let repo: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-git-')));
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'file.txt'), 'one');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('WorktreeManager with a real repository', () => {
  test('lists local branches, the current one and whether anything changed', async () => {
    const manager = new WorktreeManager();
    git('branch', 'feature/a.b');
    git('tag', 'feature/a.b');
    git('worktree', 'add', '-q', '-b', 'linked', join(repo, '.git/linked'));
    expect(await manager.getRepoGitInfo(repo)).toEqual({
      isGitRepo: true,
      gitRoot: repo,
      currentBranch: 'main',
      defaultBranch: 'main',
      branches: ['feature/a.b', 'linked', 'main'],
      isDirty: false,
    });
    writeFileSync(join(repo, 'new.txt'), 'untracked');
    expect(await manager.getRepoGitInfo(repo)).toMatchObject({ isDirty: true });
  });

  test('offers the checked-out commit of a repository without a current branch', async () => {
    git('checkout', '-q', '--detach');
    const commit = git('rev-parse', '--short', 'HEAD');
    expect(await new WorktreeManager().getRepoGitInfo(repo)).toMatchObject({
      currentBranch: commit,
      branches: [commit, 'main'],
    });
  });

  test('refuses to work on a repository that is gone instead of calling it merged', async () => {
    const manager = new WorktreeManager();
    const worktree = {
      isWorktree: true as const,
      worktreePath: join(repo, 'gone/worktree'),
      mainRepoPath: join(repo, 'gone'),
      branch: 'session/gone',
    };
    await expect(manager.getCommitsAhead(worktree)).rejects.toThrow('Failed to check commits');
    await expect(manager.removeWorktree(worktree)).rejects.toThrow('does not exist');
  });
});
