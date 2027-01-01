import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readGit } from './read-git.ts';
import { getDataDir, workerRoot } from './data-dir.ts';
import { localFileIdentity, workerFileIdentity } from './worker-file-identity.ts';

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

export const bunCacheDirectory = 'bun-install-cache';
export const cargoBuildDirectory = 'cargo-build';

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

export function jobCacheEnvironment(builds: string) {
  return {
    GOCACHE: join(builds, 'go-build'),
    GOMODCACHE: join(builds, 'go-mod'),
    npm_config_cache: join(builds, 'npm'),
    npm_config_store_dir: join(builds, 'pnpm-store'),
    pnpm_config_store_dir: join(builds, 'pnpm-store'),
  };
}

export function workerTemporaryEnvironment(scratch: string) {
  return { TMPDIR: scratch, TMP: scratch, TEMP: scratch, CLAUDE_CODE_TMPDIR: scratch };
}

export function workerWorkEnvironment(root: string, job?: string) {
  const locations = workerWorkLocations(root, job);
  return {
    ...(job
      ? {
          ...jobCacheEnvironment(locations.builds),
          ...workerTemporaryEnvironment(locations.scratch),
        }
      : {}),
    BUN_INSTALL_CACHE_DIR: join(locations.builds, bunCacheDirectory),
    HYPERNEO_WORKTREES: locations.worktrees,
    HYPERNEO_BUILDS: locations.builds,
    CARGO_BUILD_BUILD_DIR: join(locations.builds, cargoBuildDirectory),
  };
}

export const sparseRecord = (root: string) =>
  join(getDataDir(), 'work', 'sparse', workerWorkKey(root));

type SparseReadPurpose = 'cleanup' | 'worker' | 'brief';
const workerSparseProofs = new Map<string, { local: string; stable: string; expiresAt: number }>();
const workerSparseProofTtlMs = 30_000;
const workerSparseProofLimit = 128;

export async function sparseCheckoutIds(
  root: string,
  retry = false,
  purpose: SparseReadPurpose = 'cleanup'
) {
  const pointer = join(root, '.git');
  const entry = await lstat(pointer, { bigint: true });
  const local = localFileIdentity(entry);
  const cache = process.platform === 'darwin' && purpose !== 'cleanup' ? workerSparseProofs : null;
  const previous = cache?.get(root);
  if (previous?.local === local && previous.expiresAt > performance.now())
    return { stable: previous.stable, local };
  const stable = await workerFileIdentity(pointer, entry, retry);
  if (cache && stable) {
    cache.delete(root);
    if (cache.size >= workerSparseProofLimit) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(root, { local, stable, expiresAt: performance.now() + workerSparseProofTtlMs });
  }
  return { stable, local };
}

export const pendingSparseRecord = (root: string) => sparseRecord(root) + '.pending';

export function parseSparseRecord(value: string | undefined) {
  if (value === undefined) return;
  const end = value.indexOf('\n');
  if (end < 0) return;
  const [identity, workerLocal, extra] = value.slice(0, end).split('\t');
  if (identity && extra === undefined)
    return { identity, workerLocal, exclusions: value.slice(end + 1) };
}

export async function skippedDirectories(root: string, purpose: SparseReadPurpose = 'cleanup') {
  const read = (path: string) =>
    readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
  const pending = await read(pendingSparseRecord(root));
  const record = await read(sparseRecord(root));
  if (pending === undefined && record === undefined) return [];
  const { stable, local } = await sparseCheckoutIds(root, false, purpose);
  const matchingExclusions = (value: string | undefined) => {
    const entry = parseSparseRecord(value);
    if (
      entry &&
      (entry.identity === stable ||
        (purpose !== 'cleanup' &&
          (entry.identity === local || (stable === undefined && entry.workerLocal === local))))
    )
      return entry.exclusions;
  };
  const pendingExclusions = matchingExclusions(pending);
  if (pendingExclusions !== undefined) {
    const own = (await readGit(root, ['rev-parse', '--absolute-git-dir'])).trim();
    const patterns = await read(join(own, 'info', 'sparse-checkout'));
    if (patterns !== undefined) {
      const paths = parseSkippedDirectories(pendingExclusions);
      if (patterns === ['/*', ...paths.map((path) => `!/${path}`), ''].join('\n')) return paths;
    }
  }
  const exclusions = matchingExclusions(record);
  if (exclusions !== undefined) return parseSkippedDirectories(exclusions);
  if (
    purpose === 'brief' ||
    (record === undefined && (pendingExclusions !== undefined || purpose === 'worker'))
  )
    return [];
  throw new Error('Worker checkout identity changed.');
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

export const WORKTREE_CLOSEOUT_STEPS =
  'Before reporting completion, run git status --short --ignored in your assigned checkout and review what is left. Remove only disposable files you know this task created. Leave pre-existing, shared and uncertain files untouched. Keep the todo open if any task work still needs to be delivered through its normal workflow. Report remaining files and why they need to stay.';

export function workerWorkLocationsBrief(root: string, job?: string, skipped: string[] = []) {
  const locations = workerWorkLocations(root, job);
  return [
    '## Runtime Location',
    '',
    `- Worktree: ${root}`,
    ...skipped.map(
      (path) =>
        `- Skipped ${path} at checkout. To expand it from the worktree root run git restore --ignore-skip-worktree-bits -- ${path}`
    ),
    `- New worktrees: ${locations.worktrees} (HYPERNEO_WORKTREES)`,
    `- Build output: ${locations.builds} (HYPERNEO_BUILDS)`,
    `- Scratch: ${locations.scratch}`,
    'Human-readable reports belong in ~/HyperNeo/<matter>/ or the configured user folder. Link the report by its full absolute path in the card or message.',
    'Use fresh job subfolders under Build output and Scratch. For every Cargo command or script, host or cross, export CARGO_TARGET_DIR and CARGO_BUILD_BUILD_DIR together to job build paths. Keep builds, Xcode -derivedDataPath and disposable installs there, including baseline Bun project copies.',
    'Use the job’s Scratch subfolder for TMPDIR, temporary homes and other throwaway files instead of shared temp or Claude scratchpads.',
    'Keep BUN_INSTALL_CACHE_DIR in the supplied build folder when choosing a temporary home or overriding Bun install settings.',
    'Keep durable evidence, source, backups and models outside Build output and Scratch. Existing worktrees stay in place.',
    'Set up cleanup before starting the job, for example with an EXIT trap. On success, failure or interruption, stop any remaining processes started by that job and wait for its child processes to exit. Save evidence, then remove only the disposable subfolders that job created.',
    'Before reporting done or failed, stop every VM or guest you started for this job. Then delete only the disks and downloaded images you created for it. Keep logs, reports and evidence. Never touch a guest you did not start, shared base images or anything another job reads. If a guest must stay, such as when a blocked job needs it to resume, report why and give its path and size.',
    'Before making changes, note the existing tracked, untracked and ignored files in the assigned checkout so you can preserve pre-existing work.',
    WORKTREE_CLOSEOUT_STEPS,
    'Read card links with hyperneo read <link> using the issuing daemon data directory and its read-only agent credential.',
  ].join('\n');
}
