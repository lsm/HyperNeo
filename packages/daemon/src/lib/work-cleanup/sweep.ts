import { isAbsolute, relative, resolve, sep } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { planWorkRelease, type WorkFolderFacts } from './plan.ts';
import type { OutputObservation } from './outputs.ts';

type Digest = {
  removed: { directory: string; reason: string; recoveryDirectory?: string }[];
  kept: Record<string, string[]>;
  outputs?: Record<string, Omit<OutputObservation, 'reason'>[]>;
};
export type WorkCleanupDependencies = {
  signal?: AbortSignal;
  digest?: Digest;
  checkpoint?(folder: string): Promise<void>;
  list(): Promise<string[]>;
  read(folder: string): Promise<WorkFolderFacts>;
  release(folder: string): Promise<true | { keep: string } | { recoveryDirectory: string }>;
  tell(digest: Digest): Promise<void>;
};

export function insideFolder(root: string, path: string): boolean {
  const child = relative(resolve(root), resolve(path));
  return !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`);
}

export function listWorkCleanupFolders(
  folders: readonly string[],
  owned: readonly { path: string }[],
  sharedRoots: readonly string[]
): string[] {
  const known = new Set(owned.map(({ path }) => resolve(path)));
  return [...new Set(folders)].filter(
    (folder) =>
      known.has(resolve(folder)) || !sharedRoots.some((root) => insideFolder(root, folder))
  );
}

export const sweepWorkCleanup = (superpipe({})('work.cleanup.sweep.folders') as PipelineAPI)
  .input('deps')
  .pipe((deps: WorkCleanupDependencies) => deps.list(), 'deps', 'folders')
  .pipe(
    async (folders: string[], deps: WorkCleanupDependencies) => {
      const digest: Digest = deps.digest ?? { removed: [], kept: {} };
      const completed = new Set([
        ...digest.removed.map(({ directory }) => directory),
        ...Object.values(digest.kept).flat(),
      ]);
      const pending = [...new Set(folders)].filter((folder) => !completed.has(folder));
      const plan = async (folder: string) => {
        try {
          return planWorkRelease(await deps.read(folder), Date.now());
        } catch {
          return { keep: 'error' } as const;
        }
      };
      for (let offset = 0; offset < pending.length; offset += 4) {
        deps.signal?.throwIfAborted();
        const batch = pending.slice(offset, offset + 4);
        const plans = await Promise.all(batch.map(plan));
        for (const [index, folder] of batch.entries()) {
          deps.signal?.throwIfAborted();
          const first = plans[index];
          const fresh = 'remove' in first ? await plan(folder) : first;
          deps.signal?.throwIfAborted();
          const released =
            'remove' in fresh ? await deps.release(folder).catch(() => ({ keep: 'error' })) : fresh;
          deps.signal?.throwIfAborted();
          const recovery =
            released !== true && 'recoveryDirectory' in released ? released : undefined;
          const outcome = released === true || recovery ? fresh : released;
          if ('remove' in outcome)
            digest.removed.push({ directory: folder, reason: outcome.remove, ...recovery });
          else if ('keep' in outcome) (digest.kept[outcome.keep] ??= []).push(folder);
          await deps.checkpoint?.(folder);
        }
      }
      deps.signal?.throwIfAborted();
      return digest;
    },
    ['folders', 'deps'],
    'digest'
  )
  .pipe(
    async (digest: Digest, deps: WorkCleanupDependencies) => {
      await deps.tell(digest);
      return digest;
    },
    ['digest', 'deps'],
    'digest'
  )
  .endAsync('digest') as (deps: WorkCleanupDependencies) => Promise<Digest>;
