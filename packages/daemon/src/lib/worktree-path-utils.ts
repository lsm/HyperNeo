import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, normalize } from 'node:path';
import { workerRoot } from './data-dir.ts';
import { hashString32 } from './runtime-hash.ts';
import { fileExists } from './drivers/file-presence.ts';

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

async function resolveWorktreeProjectDir(
  gitRoot: string,
  onCollision?: (message: string) => void,
  projects = defaultProjectsBase()
) {
  const normalizedGitRoot = normalize(gitRoot).replace(/\\/g, '/');
  const shortKey = getProjectShortKey(normalizedGitRoot);
  const projectDir = join(projects, shortKey);
  const sentinelFile = join(projectDir, '.hyperneo-repo-root');

  if (!(await fileExists(sentinelFile))) return projectDir;
  const storedPath = await readFile(sentinelFile, 'utf-8');
  if (storedPath === normalizedGitRoot) return projectDir;
  onCollision?.(
    `Short key collision detected for "${shortKey}": expected "${storedPath}", got "${normalizedGitRoot}". Falling back to full encoding.`
  );
  return join(projects, encodeRepoPath(normalizedGitRoot));
}

export async function lookupWorktreeBaseDir(
  gitRoot: string,
  projects = defaultProjectsBase()
): Promise<string> {
  return join(await resolveWorktreeProjectDir(gitRoot, undefined, projects), 'worktrees');
}

const pendingProjectDirs = new Map<string, Promise<string>>();

export async function getWorktreeBaseDir(
  gitRoot: string,
  onCollision?: (message: string) => void,
  projects = defaultProjectsBase()
): Promise<string> {
  const key = join(projects, getProjectShortKey(normalize(gitRoot).replace(/\\/g, '/')));
  const previous = pendingProjectDirs.get(key);
  const pending = (async () => {
    await previous?.catch(() => {});
    const projectDir = await resolveWorktreeProjectDir(gitRoot, onCollision, projects);
    const sentinel = join(projectDir, '.hyperneo-repo-root');
    if (!(await fileExists(sentinel))) {
      await mkdir(projectDir, { recursive: true });
      const temporary = `${sentinel}.${crypto.randomUUID()}.tmp`;
      try {
        await writeFile(temporary, normalize(gitRoot).replace(/\\/g, '/'), { flag: 'wx' });
        await rename(temporary, sentinel);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
    }
    return join(projectDir, 'worktrees');
  })();
  pendingProjectDirs.set(key, pending);
  try {
    return await pending;
  } finally {
    if (pendingProjectDirs.get(key) === pending) pendingProjectDirs.delete(key);
  }
}
