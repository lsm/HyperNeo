import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { readGit } from '../../../daemon/src/lib/read-git.ts';

const GIT_TIMEOUT_MS = 30_000;

export const runWorktreeGit = (cwd: string, ...args: string[]): Promise<string> =>
  readGit(cwd, args, { timeoutMs: null, signal: AbortSignal.timeout(GIT_TIMEOUT_MS) });

export async function resolveRepoRoot(
  repoRoot: string
): Promise<{ commandCwd: string; dirKey: string }> {
  let cwdRoot = repoRoot;
  try {
    cwdRoot = realpathSync(repoRoot);
  } catch {
    return { commandCwd: repoRoot, dirKey: repoRoot };
  }
  let commonDir = '';
  try {
    const commonDirRaw = (await runWorktreeGit(cwdRoot, 'rev-parse', '--git-common-dir')).replace(
      /\n$/,
      ''
    );
    if (commonDirRaw) {
      commonDir = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(cwdRoot, commonDirRaw);
    }
  } catch {}
  if (!commonDir) {
    return { commandCwd: cwdRoot, dirKey: cwdRoot };
  }
  try {
    const topLevel = (await runWorktreeGit(cwdRoot, 'rev-parse', '--show-toplevel')).replace(
      /\n$/,
      ''
    );
    return { commandCwd: topLevel || cwdRoot, dirKey: projectDirKey(commonDir) };
  } catch {
    return { commandCwd: cwdRoot, dirKey: projectDirKey(commonDir) };
  }
}

function projectDirKey(commonDir: string): string {
  return basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
}

export function listWorktreeDirSlugs(worktreesDir: string): string[] {
  try {
    return readdirSync(worktreesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function worktreeGitDir(worktreePath: string): string | null {
  try {
    const raw = readFileSync(join(worktreePath, '.git'), 'utf8').trim();
    const gitdir = raw.startsWith('gitdir:') ? raw.slice('gitdir:'.length).trim() : '';
    if (!gitdir) return null;
    return isAbsolute(gitdir) ? gitdir : resolve(worktreePath, gitdir);
  } catch {
    return null;
  }
}

export function writeWorktreeClaim(worktreePath: string, spaceId: string, taskId: string): void {
  const gitdir = worktreeGitDir(worktreePath);
  if (!gitdir) return;
  try {
    writeFileSync(join(gitdir, 'hyperneo-claim'), `${spaceId}\n${taskId}`);
  } catch {}
}

export function readWorktreeClaim(
  worktreePath: string
): { spaceId: string; taskId: string } | null {
  const gitdir = worktreeGitDir(worktreePath);
  if (!gitdir) return null;
  try {
    const raw = readFileSync(join(gitdir, 'hyperneo-claim'), 'utf8').trim();
    const [spaceId, taskId] = raw.split('\n');
    if (spaceId && taskId) return { spaceId, taskId };
  } catch {}
  return null;
}

export async function worktreeCurrentBranch(worktreePath: string): Promise<string | null> {
  try {
    return (await runWorktreeGit(worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).trim();
  } catch {
    return null;
  }
}

export async function registeredWorktreePaths(commandCwd: string): Promise<Set<string>> {
  try {
    const list = await runWorktreeGit(commandCwd, 'worktree', 'list', '--porcelain', '-z');
    const paths = new Set<string>();
    for (const record of list.split('\0')) {
      if (!record.startsWith('worktree ')) continue;
      try {
        paths.add(realpathSync(record.slice('worktree '.length)));
      } catch {}
    }
    return paths;
  } catch {
    return new Set<string>();
  }
}

async function isRegisteredWorktree(commandCwd: string, worktreePath: string): Promise<boolean> {
  let target: string | null = null;
  try {
    target = realpathSync(worktreePath);
  } catch {
    return false;
  }
  return (await registeredWorktreePaths(commandCwd)).has(target);
}

export async function isLiveRegisteredWorktree(
  commandCwd: string,
  worktreePath: string
): Promise<boolean> {
  return (
    existsSync(join(worktreePath, '.git')) && (await isRegisteredWorktree(commandCwd, worktreePath))
  );
}
