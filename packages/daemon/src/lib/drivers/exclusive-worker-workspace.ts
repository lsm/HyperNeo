import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { workerRoot } from '../data-dir.ts';
import { realpath } from 'node:fs/promises';

export const EXCLUSIVE_WORKSPACE_REFUSAL = 'This folder is reserved for its owning worker.';
export class ExclusiveWorkspaceError extends Error {}

export function exclusiveWorkerRoot(workers = workerRoot()): string {
  return join(workers, 'worktrees', 'exclusive');
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return join(await canonicalPath(dirname(path)), basename(path));
  }
}

export async function isExclusiveWorkerPath(path: string): Promise<boolean> {
  const inside = (root: string, candidate: string) => {
    const entry = relative(root, candidate);
    return entry !== '..' && !entry.startsWith(`..${sep}`) && !isAbsolute(entry);
  };
  const target = resolve(path);
  const base = resolve(exclusiveWorkerRoot());
  return inside(base, target) || inside(await canonicalPath(base), await canonicalPath(target));
}
