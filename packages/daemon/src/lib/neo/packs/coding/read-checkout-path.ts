import { isAbsolute, join, relative, sep } from 'node:path';
import { workerRoot } from '../../../data-dir.ts';

export function getNeoReadCheckoutPath(
  owner: string,
  repo: string,
  workers = workerRoot()
): string {
  if ([owner, repo].some((name) => !/^[a-z\d_.-]+$/i.test(name) || name === '.' || name === '..'))
    throw new Error('GitHub owner and repository must be single path segments');
  return join(workers, 'worktrees', owner.toLowerCase(), repo.toLowerCase(), 'neo-read');
}

export function isNeoReadCheckoutPath(folder: string, workers = workerRoot()): boolean {
  const [owner = '', repo = '', leaf] = relative(join(workers, 'worktrees'), folder).split(sep);
  return leaf === 'neo-read' && owner !== '..' && !isAbsolute(owner) && repo !== '';
}
