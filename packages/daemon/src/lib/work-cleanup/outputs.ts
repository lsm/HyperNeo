import { tryOutputRemoval } from './output-lease.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { lstat, readFile, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { identity, registry, receipt, outputs } from './output-ownership.ts';
import type { Database } from '../../storage/database.ts';
import { workCleanupReads } from '../../storage/repositories/work-cleanup-worker.ts';
import type { WorkRef } from '../drivers/types.ts';
import { folderInUse } from '../drivers/work-placement.ts';

async function disposable(
  path: string,
  files: Map<string, bigint>,
  directories: string[]
): Promise<boolean> {
  if ((await realpath(path)) !== path) return false;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    const name = entry.isFile() ? entry.name.replace(/\.swiftsourceinfo$/, '') : entry.name;
    if (/^(\.|.*(?:backup|draft|source|model|\.bak|\.keep))/i.test(name)) return false;
    if (entry.isDirectory()) {
      if (!(await disposable(child, files, directories))) return false;
    } else if (
      entry.isFile() &&
      /\.(?:o|pcm|swiftmodule|swiftdoc|swiftsourceinfo|rmeta|rlib|class|pyc|tsbuildinfo)$/.test(
        entry.name
      )
    ) {
      const file = await lstat(child, { bigint: true });
      if (!file.isFile() || file.nlink !== 1n) return false;
      files.set(child, file.ino);
    } else return false;
  }
  directories.push(path);
  return true;
}

export const releaseWorkerOutputs = (superpipe({})('work.outputs.release') as PipelineAPI)
  .input(['db', 'ref'])
  .pipe(async () => new Set(await readdir(registry()).catch(() => [])), undefined, 'names')
  .pipe(
    async (db: Database, ref: WorkRef | undefined, names: Set<string>) => {
      if (!names.size) return;
      const finished = (path?: string) =>
        db.gateway.call(workCleanupReads, 'finishedOutputs', ref, path);
      for (const folder of await finished()) {
        for (const path of outputs(folder)) {
          if (!names.has(basename(receipt(path)))) continue;
          let release: (() => void) | undefined;
          try {
            const owner = await readFile(receipt(path), 'utf8');
            if (!owner.startsWith(folder + '\n')) continue;
            const present = await lstat(path).catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return null;
              throw error;
            });
            if (!present) {
              release = tryOutputRemoval();
              if (!release) continue;
              if (owner === (await readFile(receipt(path), 'utf8'))) await unlink(receipt(path));
              continue;
            }
            if (owner !== (await identity(folder, path))) continue;
            const files = new Map<string, bigint>();
            const directories: string[] = [];
            const canonical = await realpath(path);
            if (
              !(await disposable(canonical, files, directories)) ||
              (await folderInUse(path, true))
            )
              continue;
            release = tryOutputRemoval();
            if (!release) continue;
            if (
              !(await finished(path)).includes(folder) ||
              owner !== (await identity(folder, path))
            )
              continue;
            for (const [file, ino] of files) {
              if (
                (await realpath(file)) !== file ||
                (await lstat(file, { bigint: true })).ino !== ino
              )
                throw new Error('Worker output changed');
              await unlink(file);
            }
            for (const directory of directories) await rmdir(directory);
            await unlink(receipt(path));
          } catch {
            continue;
          } finally {
            release?.();
          }
        }
      }
    },
    ['db', 'ref', 'names'],
    'released'
  )
  .endAsync('released') as (db: Database, ref?: WorkRef) => Promise<void>;
