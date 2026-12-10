import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, normalize } from 'node:path';
import { getDataDir } from './data-dir.ts';
import { hashString32 } from './runtime-hash.ts';

export function encodeRepoPath(repoPath: string): string {
  const normalizedPath = repoPath.replace(/\\/g, '/');

  const encoded = normalizedPath.startsWith('/')
    ? '-' + normalizedPath.slice(1).replace(/\//g, '-')
    : '-' + normalizedPath.replace(/\//g, '-');

  return encoded;
}

export function getProjectShortKey(repoPath: string): string {
  const normalizedPath = normalize(repoPath).replace(/\\/g, '/');
  const lastComponent = basename(normalizedPath);
  const sanitized = lastComponent.replace(/[^a-zA-Z0-9_-]/g, '-') || 'project';
  const hash8 = hashString32(normalizedPath).toString(16).padStart(8, '0');
  return `${sanitized}-${hash8}`;
}

function resolveWorktreeProjectDir(gitRoot: string, onCollision?: (message: string) => void) {
  const normalizedGitRoot = normalize(gitRoot).replace(/\\/g, '/');
  const shortKey = getProjectShortKey(normalizedGitRoot);
  const projects = process.env.TEST_WORKTREE_BASE_DIR || join(getDataDir(), 'projects');
  const projectDir = join(projects, shortKey);
  const sentinelFile = join(projectDir, '.hyperneo-repo-root');

  if (!existsSync(sentinelFile)) return projectDir;
  const storedPath = readFileSync(sentinelFile, 'utf-8');
  if (storedPath === normalizedGitRoot) return projectDir;
  onCollision?.(
    `Short key collision detected for "${shortKey}": expected "${storedPath}", got "${normalizedGitRoot}". Falling back to full encoding.`
  );
  return join(projects, encodeRepoPath(normalizedGitRoot));
}

export function lookupWorktreeBaseDir(gitRoot: string): string {
  return join(resolveWorktreeProjectDir(gitRoot), 'worktrees');
}

export function getWorktreeBaseDir(
  gitRoot: string,
  onCollision?: (message: string) => void
): string {
  const projectDir = resolveWorktreeProjectDir(gitRoot, onCollision);
  const sentinel = join(projectDir, '.hyperneo-repo-root');
  if (!existsSync(sentinel)) {
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(sentinel, normalize(gitRoot).replace(/\\/g, '/'));
  }
  return join(projectDir, 'worktrees');
}
