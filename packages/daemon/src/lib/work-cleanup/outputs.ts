import { outputOwner } from '../work-locations.ts';
import { tryOutputRemoval } from './output-lease.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { constants } from 'node:fs';
import { open, rename, lstat, readFile, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { identity, registry, receipt, outputs } from './output-ownership.ts';
import type { Database } from '../../storage/database.ts';
import { workCleanupReads } from '../../storage/repositories/work-cleanup-worker.ts';
import type { WorkRef } from '../drivers/types.ts';
import { folderInUse } from '../drivers/work-placement.ts';

type SessionCheck = (
  path: string,
  workspace: string | undefined,
  originalRoot?: string,
  owners?: WorkRef[]
) => Promise<boolean>;
const sessionChecks = new WeakMap<Database['gateway'], SessionCheck>();
export function setOutputSessionCheck(db: Database, check: SessionCheck) {
  sessionChecks.set(db.gateway, check);
}

async function missing(path: string) {
  return lstat(path).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
  );
}

const protectedName =
  /^(\.|.*(?:backup|draft|source|model|evidence|fixture|rollback|archive|snapshot|\.bak|\.keep|\.app))/i;

async function compileCache(path: string, name: string, original: string) {
  if (
    !/^[a-f0-9]{8}(?:[a-f0-9]{8})?$/.test(name) ||
    !/^v\d+\.\d+\.\d+-[a-z0-9_]+-[a-f0-9]+-\d+$/.test(basename(original)) ||
    basename(dirname(original)) !== 'node-compile-cache'
  )
    return false;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const header = Buffer.alloc(4);
    if ((await handle.read(header)).bytesRead !== 4) return false;
    return header.readUInt32LE() === (name.length === 16 ? 0xb0bcace2 : 0x8adfdbb2);
  } finally {
    await handle.close();
  }
}

async function disposable(
  path: string,
  files: Map<string, string>,
  directories: string[],
  device: bigint,
  original = path
): Promise<boolean> {
  const dir = await lstat(path, { bigint: true });
  if (
    dir.dev !== device ||
    Number(dir.uid) !== process.getuid?.() ||
    !dir.isDirectory() ||
    (await realpath(path)) !== path
  )
    return false;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    const name = entry.isFile() ? entry.name.replace(/\.swiftsourceinfo$/, '') : entry.name;
    if (protectedName.test(name)) return false;
    if (entry.isDirectory()) {
      if (!(await disposable(child, files, directories, device, join(original, name))))
        return false;
    } else if (
      entry.isFile() &&
      (/\.(?:o|pcm|swiftmodule|swiftdoc|swiftsourceinfo|rmeta|rlib|class|pyc|tsbuildinfo)$/.test(
        entry.name
      ) ||
        (await compileCache(child, entry.name, original)))
    ) {
      const file = await lstat(child, { bigint: true });
      if (!file.isFile() || file.nlink !== 1n || file.uid !== dir.uid || file.dev !== device)
        return false;
      files.set(child, [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':'));
    } else return false;
  }
  directories.push(path);
  return true;
}

async function* candidates(root: string, device: bigint) {
  const pending = [root];
  for (const path of pending) {
    const { dev, ino, uid } = await lstat(path, { bigint: true });
    if (dev !== device || Number(uid) !== process.getuid?.() || (await realpath(path)) !== path)
      continue;
    const files = new Map<string, string>();
    const directories: string[] = [];
    if (await disposable(path, files, directories, dev)) {
      if (path === root || files.size) yield { canonical: path, files, directories, ino };
      continue;
    }
    if (!(await missing(join(path, '.git')))) continue;
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (!entry.isDirectory() || protectedName.test(entry.name)) continue;
      if (path === root || (dirname(path) === root && entry.name === 'node-compile-cache'))
        pending.push(join(path, entry.name));
    }
  }
}

export const releaseWorkerOutputs = (superpipe({})('work.outputs.release') as PipelineAPI)
  .input(['db', 'ref'])
  .pipe(async () => new Set(await readdir(registry()).catch(() => [])), undefined, 'names')
  .pipe(
    async (db: Database, ref: WorkRef | undefined, names: Set<string>) => {
      const occupied = sessionChecks.get(db.gateway);
      if (!names.size || !occupied) return;
      const finished = (path?: string, workspace?: string) =>
        db.gateway.call(workCleanupReads, 'finishedOutputs', ref, path, workspace);
      for (const { folder, job, owners } of await finished()) {
        const key = outputOwner(folder, job);
        for (const path of outputs(folder, job)) {
          if (!names.has(basename(receipt(path)))) continue;
          let release: (() => void) | undefined;
          try {
            const owner = await readFile(receipt(path), 'utf8');
            if (!owner.startsWith(key + '\n')) continue;
            const present = await lstat(path, { bigint: true }).catch(
              (error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return null;
                throw error;
              }
            );
            if (!present) {
              release = tryOutputRemoval();
              if (!release) continue;
              if (owner === (await readFile(receipt(path), 'utf8'))) await unlink(receipt(path));
              continue;
            }
            if (owner !== (await identity(key, path))) continue;
            const root = await realpath(path);
            const stillFinished = async () =>
              (await finished(path, folder)).some(
                (row) =>
                  row.folder === folder &&
                  row.job === job &&
                  (!job || JSON.stringify(row.owners) === JSON.stringify(owners))
              );
            const inSession = (candidate: string, original?: string) =>
              occupied(candidate, job ? undefined : folder, original, job ? owners : undefined);
            const jobs = candidates(root, present.dev);
            for await (const { canonical, files, directories, ino } of jobs) {
              if ((await folderInUse(root, true)) || (await inSession(root))) break;
              release = tryOutputRemoval();
              if (!release) break;
              if (
                !(await stillFinished()) ||
                owner !== (await identity(key, path)) ||
                owner !== (await readFile(receipt(path), 'utf8')) ||
                (await realpath(canonical)) !== canonical ||
                !(await missing(join(root, '.git'))) ||
                (canonical !== root && !(await missing(join(dirname(canonical), '.git'))))
              )
                break;
              const isolated = join(
                dirname(root),
                '.' + basename(path) + '-' + crypto.randomUUID()
              );
              await rename(canonical, isolated);
              try {
                const moved = await lstat(isolated, { bigint: true });
                if (
                  !moved.isDirectory() ||
                  moved.dev !== present.dev ||
                  moved.ino !== ino ||
                  (await folderInUse(isolated, true))
                )
                  continue;
                const current = new Map<string, string>();
                const dirs: string[] = [];
                if (
                  !(await disposable(isolated, current, dirs, moved.dev, canonical)) ||
                  current.size !== files.size ||
                  dirs.length !== directories.length ||
                  [...current].some(
                    ([file, stamp]) => files.get(canonical + file.slice(isolated.length)) !== stamp
                  ) ||
                  !(await stillFinished())
                )
                  continue;
                if (await inSession(isolated, root)) break;
                for (const file of current.keys()) await unlink(file);
                for (const directory of dirs) await rmdir(directory);
                if (root === canonical) await unlink(receipt(path));
              } finally {
                if ((await missing(canonical)) && !(await missing(isolated)))
                  await rename(isolated, canonical);
                release();
                release = undefined;
              }
            }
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
