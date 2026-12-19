import { isAbsolute, join, relative, sep } from 'node:path';
import { getDataDir, workerRoot } from '../../../data-dir.ts';

export function getNeoReadCheckoutPath(
  owner: string,
  repo: string,
  workers = workerRoot()
): string {
  if ([owner, repo].some((name) => !/^[a-z\d_.-]+$/i.test(name) || name === '.' || name === '..'))
    throw new Error('GitHub owner and repository must be single path segments');
  return join(workers, 'worktrees', owner.toLowerCase(), repo.toLowerCase(), 'neo-read');
}

function isReadCheckoutUnder(folder: string, workers: string): boolean {
  const [owner = '', repo = '', leaf] = relative(join(workers, 'worktrees'), folder).split(sep);
  return leaf === 'neo-read' && owner !== '..' && !isAbsolute(owner) && repo !== '';
}

export function isNeoReadCheckoutPath(
  folder: string,
  workers = workerRoot(),
  data = getDataDir()
): boolean {
  return isReadCheckoutUnder(folder, workers) || isReadCheckoutUnder(folder, data);
}
