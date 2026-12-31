import { lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { cleanupGit, linkedCleanupStatus } from './work-placement.ts';
import {
  legacyTrackedClaudeSettings,
  readGeneratedPaths,
  statusWithoutClaudeSettings,
} from './worktree-cleanup-facts.ts';
import { recoverableArchiveEntry } from './worktree-recovery.ts';

const LISTED_LEFTOVERS = 20;

export const WorkerFolderSchema = z.discriminatedUnion('state', [
  z.object({ state: z.enum(['clean', 'gone', 'not_git', 'not_owned']) }),
  z.object({
    state: z.literal('leftovers'),
    paths: z.array(z.string()).max(LISTED_LEFTOVERS),
    count: z.number().int().positive(),
  }),
]);
export type WorkerFolder = z.infer<typeof WorkerFolderSchema>;

export const describeLeftovers = ({
  paths,
  count,
}: Extract<WorkerFolder, { state: 'leftovers' }>): string =>
  `${count} ${count === 1 ? 'file' : 'files'} left: ${paths.join(', ')}${count > paths.length ? ', …' : ''}`;

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  );

export async function readWorkerFolder(
  checkout: string | null,
  recoverTracked = false,
  job?: string,
  recoverUntracked = false
): Promise<WorkerFolder> {
  if (!checkout) return { state: 'not_owned' };
  if (!(await exists(checkout))) return { state: 'gone' };
  const git = cleanupGit(checkout, { LC_ALL: 'C' });
  const own = await git
    .raw(['rev-parse', '--path-format=absolute', '--git-dir'])
    .then((path) => path.trim())
    .catch((error: unknown) => {
      if (String(error).includes('not a git repository')) return null;
      throw error;
    });
  if (own === null) return { state: 'not_git' };
  const common = (
    await git.raw(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  ).trim();
  if (own === common && !(await exists(join(own, 'hyperneo-source-checkout'))))
    return { state: 'not_owned' };

  const paths: string[] = [];
  const status = statusWithoutClaudeSettings(await linkedCleanupStatus(checkout));
  for (const entry of status.split('\0').filter(Boolean)) {
    const path = entry.slice(3);
    const tracked = !/^(?:\?\?|!!) /.test(entry);
    if (recoverTracked && own !== common) {
      if (recoverableArchiveEntry(entry, recoverUntracked)) continue;
      if (
        legacyTrackedClaudeSettings(entry) &&
        (await readGeneratedPaths(git, checkout, entry, true, job, true))
      )
        continue;
    }
    if (
      !tracked &&
      basename(path) === '.DS_Store' &&
      (await readGeneratedPaths(git, checkout, entry, true))
    )
      continue;
    paths.push(path);
  }
  return paths.length
    ? { state: 'leftovers', paths: paths.slice(0, LISTED_LEFTOVERS), count: paths.length }
    : { state: 'clean' };
}
