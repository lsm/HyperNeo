import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, normalize } from 'node:path';
import { workerRoot } from './data-dir.ts';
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

const defaultProjectsBase = () =>
  process.env.TEST_WORKTREE_BASE_DIR || join(workerRoot(), 'projects');

function resolveWorktreeProjectDir(
  gitRoot: string,
  onCollision?: (message: string) => void,
  projects = defaultProjectsBase()
) {
  const normalizedGitRoot = normalize(gitRoot).replace(/\\/g, '/');
  const shortKey = getProjectShortKey(normalizedGitRoot);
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

export function lookupWorktreeBaseDir(gitRoot: string, projects = defaultProjectsBase()): string {
  return join(resolveWorktreeProjectDir(gitRoot, undefined, projects), 'worktrees');
}

export function getWorktreeBaseDir(
  gitRoot: string,
  onCollision?: (message: string) => void,
  projects = defaultProjectsBase()
): string {
  const projectDir = resolveWorktreeProjectDir(gitRoot, onCollision, projects);
  const sentinel = join(projectDir, '.hyperneo-repo-root');
  if (!existsSync(sentinel)) {
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(sentinel, normalize(gitRoot).replace(/\\/g, '/'));
  }
  return join(projectDir, 'worktrees');
}
