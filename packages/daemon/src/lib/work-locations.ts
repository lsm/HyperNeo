import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { getDataDir, workerRoot } from './data-dir.ts';

interface WorkerWorkLocations {
  worktrees: string;
  builds: string;
  scratch: string;
  cache: string;
  ghConfig: string;
}

const evidenceDir = () => join(getDataDir(), 'work', 'evidence');

export const todoEvidenceFile = (todoId: string) => join(evidenceDir(), todoId, 'result.md');

export const workerWorkKey = (root: string) =>
  `hn-${createHash('sha256').update(root).digest('hex').slice(0, 12)}`;

export function workerWorkLocations(root: string): WorkerWorkLocations {
  const dataDir = getDataDir();
  const workers = workerRoot();
  const key = workerWorkKey(root);
  const scratch = join(workers, 'work', 'scratch', key);
  return {
    worktrees: join(workers, 'worktrees'),
    builds: join(workers, 'work', 'builds', key),
    scratch,
    cache: join(scratch, 'cache'),
    ghConfig: join(dataDir, 'work', 'gh-config', key),
  };
}

export function workerWorkEnvironment(root: string) {
  const locations = workerWorkLocations(root);
  return {
    HYPERNEO_WORKTREES: locations.worktrees,
    HYPERNEO_BUILDS: locations.builds,
  };
}

export function workerWorkLocationsBrief(root: string) {
  const locations = workerWorkLocations(root);
  return [
    '## Runtime Location',
    '',
    `- Worktree: ${root}`,
    `- New worktrees: ${locations.worktrees} (HYPERNEO_WORKTREES)`,
    `- Build output: ${locations.builds} (HYPERNEO_BUILDS)`,
    `- Scratch: ${locations.scratch}`,
    'Human-readable reports belong in ~/HyperNeo/<matter>/ or the configured user folder. Link the report by its full absolute path in the card or message.',
    'Use separate subfolders of Build output for builds and disposable dependency installs, including verification runs. Point CARGO_TARGET_DIR and Xcode -derivedDataPath there. Run baseline Bun installs in a disposable project copy there.',
    'Set TMPDIR to Scratch for throwaway files. Create temporary folders there instead of in shared temp or Claude scratchpads.',
    'Both folders are disposable. Keep durable evidence, source, backups and models outside them. Existing worktrees stay in place.',
    'Read card links with hyperneo read <link> using the issuing daemon data directory and its read-only agent credential.',
  ].join('\n');
}
