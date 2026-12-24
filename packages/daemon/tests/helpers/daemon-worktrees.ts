import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

export function createDaemonWorktreeBase(parent: string = tmpdir()): string {
  return mkdtempSync(join(parent, 'daemon-worktrees-'));
}

export function removeDaemonWorktrees(base: string): void {
  if (!existsSync(base)) return;
  const prefix = `${realpathSync(base)}${sep}`;
  for (const project of readdirSync(base)) {
    const sentinel = ['.hyperneo-repo-cwd', '.hyperneo-repo-root']
      .map((name) => join(base, project, name))
      .find((path) => existsSync(path));
    if (!sentinel) continue;
    const cwd = readFileSync(sentinel, 'utf8');
    const git = (...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });
    const listed: string = git('worktree', 'list', '--porcelain').stdout ?? '';
    for (const block of listed.split('\n\n')) {
      const path = block.match(/^worktree (.+)$/m)?.[1];
      if (!path?.startsWith(prefix)) continue;
      git('worktree', 'remove', '--force', path);
      const branch = block.match(/^branch refs\/heads\/(space\/.+)$/m)?.[1];
      if (branch) git('branch', '-D', branch);
    }
  }
  rmSync(base, { recursive: true, force: true });
}
