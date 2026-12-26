import superpipe, { type PipelineAPI } from 'superpipe';
import { lstat, mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { getDataDir, workerRoot } from '../data-dir.ts';
import { workerWorkLocations } from '../work-locations.ts';

export const registry = () => join(getDataDir(), 'work', 'output-owners');
export const receipt = (path: string) =>
  join(registry(), basename(path) + '.' + basename(dirname(path)));
export const outputs = (folder: string) => {
  const { builds, scratch } = workerWorkLocations(folder);
  return [builds, scratch];
};

export async function identity(folder: string, path: string) {
  const entry = await lstat(path, { bigint: true });
  if (
    !entry.isDirectory() ||
    Number(entry.uid) !== process.getuid?.() ||
    (await realpath(path)) !==
      join(await realpath(workerRoot()), 'work', basename(dirname(path)), basename(path))
  )
    throw new Error('Worker runtime roots must be owned private directories');
  return [folder, entry.dev, entry.ino, entry.birthtimeNs].join('\n');
}

export const prepareWorkerOutputs = (superpipe({})('work.outputs.prepare') as PipelineAPI)
  .input('folder')
  .pipe((folder: string) => (isAbsolute(folder) ? outputs(folder) : []), 'folder', 'paths')
  .pipe(
    async (folder: string, paths: string[]) => {
      let createdScratch = false;
      for (const path of paths) {
        await mkdir(dirname(path), { recursive: true });
        if (
          (await realpath(dirname(path))) !==
          join(await realpath(workerRoot()), 'work', basename(dirname(path)))
        )
          throw new Error('Unverified output parent');
        try {
          await mkdir(path, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
          throw error;
        }
        createdScratch ||= basename(dirname(path)) === 'scratch';
        if (!process.getuid) continue;
        const owner = await identity(folder, path);
        await mkdir(registry(), { recursive: true, mode: 0o700 });
        await unlink(receipt(path)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        await writeFile(receipt(path), owner, { flag: 'wx', mode: 0o600 });
      }
      return createdScratch;
    },
    ['folder', 'paths'],
    'createdScratch'
  )
  .endAsync('createdScratch') as (folder: string) => Promise<boolean>;
