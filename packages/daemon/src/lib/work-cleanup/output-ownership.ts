import superpipe, { type PipelineAPI } from 'superpipe';
import { lstat, mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { getDataDir, workerRoot } from '../data-dir.ts';
import { outputOwner, workerWorkLocations } from '../work-locations.ts';
import { unverifiedWorkerIdentity, workerFileIdentity } from '../worker-file-identity.ts';

export const registry = () => join(getDataDir(), 'work', 'output-owners');
export const receipt = (path: string) =>
  join(registry(), basename(path) + '.' + basename(dirname(path)));
export const outputs = (folder: string, job?: string) => {
  const { builds, scratch } = workerWorkLocations(folder, job);
  return [builds, scratch];
};

async function outputDirectory(
  path: string,
  resolvePath: (path: string) => Promise<string> = realpath
) {
  const canonical = await resolvePath(path);
  const entry = await lstat(path, { bigint: true });
  if (!entry.isDirectory() || Number(entry.uid) !== process.getuid?.())
    throw new Error('Worker runtime roots must be owned private directories');
  if (
    canonical !==
    join(await resolvePath(workerRoot()), 'work', basename(dirname(path)), basename(path))
  )
    return null;
  return entry;
}

export async function identity(
  folder: string,
  path: string,
  resolvePath: (path: string) => Promise<string> = realpath
) {
  const entry = await outputDirectory(path, resolvePath);
  const binding = entry && (await workerFileIdentity(path, entry));
  return binding && [folder, ...binding.split(':')].join('\n');
}

export const prepareWorkerOutputs = (superpipe({})('work.outputs.prepare') as PipelineAPI)
  .input(['folder', 'job'])
  .pipe(
    (folder: string, job?: string) => (isAbsolute(folder) ? outputs(folder, job) : []),
    ['folder', 'job'],
    'paths'
  )
  .pipe(
    async (folder: string, paths: string[], job?: string) => {
      let createdScratch = false;
      for (const path of paths) {
        const scratch = basename(dirname(path)) === 'scratch';
        await mkdir(dirname(path), { recursive: true });
        try {
          await mkdir(path, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          if (job && scratch) {
            const owner = process.getuid
              ? await outputDirectory(path)
              : (await lstat(path)).isDirectory();
            if (!owner) throw new Error('Job scratch resolves outside the worker directory');
          }
          continue;
        }
        createdScratch ||= scratch;
        if (!process.getuid) continue;
        const entry = await outputDirectory(path);
        if (!entry) {
          if (job && scratch) throw new Error('Job scratch resolves outside the worker directory');
          continue;
        }
        const binding = (await workerFileIdentity(path, entry, true)) ?? unverifiedWorkerIdentity;
        const owner = [outputOwner(folder, job), ...binding.split(':')].join('\n');
        await mkdir(registry(), { recursive: true, mode: 0o700 });
        await unlink(receipt(path)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        await writeFile(receipt(path), owner, { flag: 'wx', mode: 0o600 });
      }
      return createdScratch;
    },
    ['folder', 'paths', 'job'],
    'createdScratch'
  )
  .endAsync('createdScratch') as (folder: string, job?: string) => Promise<boolean>;
