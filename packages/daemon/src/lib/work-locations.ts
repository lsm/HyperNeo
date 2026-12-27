import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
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

export const outputOwner = (root: string, job?: string) =>
  job ? JSON.stringify([root, job]) : root;

export function workerWorkLocations(root: string, job?: string): WorkerWorkLocations {
  const dataDir = getDataDir();
  const workers = workerRoot();
  const key = workerWorkKey(outputOwner(root, job));
  const scratch = join(workers, 'work', 'scratch', key);
  return {
    worktrees: join(workers, 'worktrees'),
    builds: join(workers, 'work', 'builds', key),
    scratch,
    cache: join(scratch, 'cache'),
    ghConfig: join(dataDir, 'work', 'gh-config', workerWorkKey(root)),
  };
}

export function workerWorkEnvironment(root: string, job?: string) {
  const locations = workerWorkLocations(root, job);
  return {
    HYPERNEO_WORKTREES: locations.worktrees,
    HYPERNEO_BUILDS: locations.builds,
  };
}

export const sparseRecord = (root: string) =>
  join(getDataDir(), 'work', 'sparse', workerWorkKey(root));

export function sparseCheckoutId(root: string) {
  const stat = lstatSync(join(root, '.git'), { bigint: true });
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

export function skippedDirectories(root: string) {
  const file = sparseRecord(root);
  if (!existsSync(file)) return [];
  const record = readFileSync(file, 'utf8');
  const prefix = `${sparseCheckoutId(root)}\n`;
  if (!record.startsWith(prefix)) throw new Error('Worker checkout identity changed.');
  return parseSkippedDirectories(record.slice(prefix.length));
}

export function parseSkippedDirectories(value: string) {
  const paths = value.split(',');
  if (
    paths.some(
      (path) =>
        !/^(?:[a-zA-Z0-9_.-]+\/)+$/.test(path) ||
        path
          .split('/')
          .some((part) => part === '.' || part === '..' || part.toLowerCase() === '.git')
    )
  )
    throw new Error(
      'Invalid worker exclusion. Use comma-separated repository directories ending in /.'
    );
  return paths;
}

export function workerWorkLocationsBrief(root: string, job?: string) {
  const locations = workerWorkLocations(root, job);
  return [
    '## Runtime Location',
    '',
    `- Worktree: ${root}`,
    ...skippedDirectories(root).map(
      (path) =>
        `- Skipped ${path} at checkout. To expand it from the worktree root run git restore --ignore-skip-worktree-bits -- ${path}`
    ),
    `- New worktrees: ${locations.worktrees} (HYPERNEO_WORKTREES)`,
    `- Build output: ${locations.builds} (HYPERNEO_BUILDS)`,
    `- Scratch: ${locations.scratch}`,
    'Human-readable reports belong in ~/HyperNeo/<matter>/ or the configured user folder. Link the report by its full absolute path in the card or message.',
    'Create fresh subfolders for each job under Build output and Scratch. Put builds and disposable dependency installs in the job’s build subfolder. Point CARGO_TARGET_DIR and Xcode -derivedDataPath there and run baseline Bun installs in a disposable project copy there.',
    'Use the job’s Scratch subfolder for TMPDIR, temporary homes and other throwaway files instead of shared temp or Claude scratchpads.',
    'Keep durable evidence, source, backups and models outside Build output and Scratch. Existing worktrees stay in place.',
    'Set up cleanup before starting the job, for example with an EXIT trap. On success, failure or interruption, stop any remaining processes started by that job and wait for its child processes to exit. Save evidence, then remove only the disposable subfolders that job created.',
    'Read card links with hyperneo read <link> using the issuing daemon data directory and its read-only agent credential.',
  ].join('\n');
}
