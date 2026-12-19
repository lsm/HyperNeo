import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getDataDir, workerRoot } from '../data-dir.ts';

export const EXCLUSIVE_WORKSPACE_REFUSAL = 'This folder is reserved for its owning worker.';
export class ExclusiveWorkspaceError extends Error {}

export function exclusiveWorkerRoot(workers = workerRoot()): string {
  return join(workers, 'worktrees', 'exclusive');
}

export function exclusiveWorkerRoots(data = getDataDir()): string[] {
  return [exclusiveWorkerRoot(), join(data, 'worktrees', 'exclusive')];
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return join(canonicalPath(dirname(path)), basename(path));
  }
}

export function isExclusiveWorkerPath(path: string): boolean {
  const inside = (root: string, candidate: string) => {
    const entry = relative(root, candidate);
    return entry !== '..' && !entry.startsWith(`..${sep}`) && !isAbsolute(entry);
  };
  const target = resolve(path);
  return exclusiveWorkerRoots().some((root) => {
    const base = resolve(root);
    return inside(base, target) || inside(canonicalPath(base), canonicalPath(target));
  });
}
