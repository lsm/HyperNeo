import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream, type Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { GitReader } from '../read-git.ts';

export function recoverableTrackedEntry(entry: string): boolean {
  const path = entry.slice(3);
  return (
    /^(?: M|M |MM|MD|A |AM|AD| D|D ) /.test(entry) &&
    !!path &&
    !path.includes('\ufffd') &&
    !/(^|\/)(?:\.claude\/settings\.local\.json|\.env(?:\.[^/]*)?|credentials?|auth\.json|[^/]+\.(?:pem|key|p12|pfx))$/i.test(
      path
    )
  );
}

async function fingerprint(stream: NodeJS.ReadableStream) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of stream) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function syncFile(path: string) {
  const fd = await open(path, 'r+');
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

function insideCheckout(checkout: string, path: string) {
  const child = relative(checkout, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`);
}

async function resolveRecoveryPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(await resolveRecoveryPath(dirname(path)), basename(path));
  }
}

async function regularFile(path: string) {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || (await realpath(path)) !== path)
    throw new Error('Recovery can only copy ordinary worktree files.');
  return info;
}

async function readWorktreeFile<T>(
  path: string,
  expected: Stats,
  read: (stream: NodeJS.ReadableStream) => Promise<T>
): Promise<T> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const input = await open(path, flags);
  try {
    const opened = await input.stat();
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino)
      throw new Error('A worktree file was replaced during recovery.');
    return await read(input.createReadStream({ autoClose: false }));
  } finally {
    await input.close();
  }
}

async function prepareRecovery(
  checkout: string,
  base: string,
  paths: readonly string[],
  recoveryRoot: string
) {
  if (
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base) ||
    !paths.length ||
    new Set(paths).size !== paths.length ||
    paths.some(
      (path) =>
        !path ||
        isAbsolute(path) ||
        path
          .split(/[\\/]/)
          .some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
    )
  )
    throw new Error('Recovery requires a commit and relative tracked paths.');

  return privateRecoveryRoot(checkout, recoveryRoot);
}

async function privateRecoveryRoot(checkout: string, recoveryRoot: string) {
  const source = await realpath(checkout);
  if (insideCheckout(source, await resolveRecoveryPath(resolve(recoveryRoot))))
    throw new Error('Recovery requires a private directory outside the worker checkout.');
  await mkdir(recoveryRoot, { recursive: true, mode: 0o700 });
  const root = await realpath(recoveryRoot);
  const info = await lstat(recoveryRoot);
  if (
    !info.isDirectory() ||
    (process.platform !== 'win32' && (info.mode & 0o077) !== 0) ||
    insideCheckout(source, root)
  )
    throw new Error('Recovery requires a private directory outside the worker checkout.');

  return { source, root };
}

type SavedWorktreeFile =
  | { path: string; file: null; mode: null }
  | ({ path: string; file: string; mode: number } & Awaited<ReturnType<typeof fingerprint>>);

async function saveRecovery(
  git: GitReader,
  checkout: string,
  base: string,
  paths: readonly string[],
  { source, root }: Awaited<ReturnType<typeof prepareRecovery>>
): Promise<string> {
  const directory = await mkdtemp(join(root, 'worktree-'));
  const captureIndex = (file: string) =>
    git.raw([
      '--literal-pathspecs',
      'diff',
      '--binary',
      '--full-index',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      `--output=${file}`,
      '--cached',
      base,
      '--',
      ...paths,
    ]);

  try {
    const indexPath = join(directory, 'staged.patch');
    await captureIndex(indexPath);
    const index = { file: 'staged.patch', ...(await fingerprint(createReadStream(indexPath))) };
    await syncFile(indexPath);
    const files: SavedWorktreeFile[] = [];
    for (const [number, path] of paths.entries()) {
      const original = join(source, path);
      const expected = await regularFile(original);
      if (!expected) {
        files.push({ path, file: null, mode: null });
        continue;
      }
      const file = `working-${number}`;
      const backup = join(directory, file);
      await readWorktreeFile(original, expected, (stream) =>
        pipeline(stream, createWriteStream(backup, { flags: 'wx', mode: 0o600 }))
      );
      files.push({
        path,
        file,
        mode: expected.mode & 0o777,
        ...(await fingerprint(createReadStream(backup))),
      });
      await syncFile(backup);
    }

    const recheck = join(directory, 'recheck.patch');
    await captureIndex(recheck);
    if ((await fingerprint(createReadStream(recheck))).sha256 !== index.sha256)
      throw new Error('The index changed during recovery.');
    await unlink(recheck);
    for (const saved of files) {
      const original = join(source, saved.path);
      const current = await regularFile(original);
      if (
        saved.mode === null
          ? current !== null
          : !current ||
            (current.mode & 0o777) !== saved.mode ||
            (await readWorktreeFile(original, current, fingerprint)).sha256 !== saved.sha256
      )
        throw new Error('The worktree changed during recovery.');
    }
    if ((await git.raw(['rev-parse', 'HEAD'])).trim() !== base)
      throw new Error('The checkout commit changed during recovery.');

    const contents = JSON.stringify({ base, checkout, index, files });
    const identity = createHash('sha256').update(contents).digest('hex');
    const published = join(root, `worktree-${identity}`);
    const pendingReceipt = join(directory, 'receipt.tmp');
    const receipt = await open(pendingReceipt, 'wx', 0o600);
    try {
      await receipt.writeFile(contents);
      await receipt.sync();
    } finally {
      await receipt.close();
    }
    await rename(pendingReceipt, join(directory, 'receipt.json'));
    let saved = directory;
    try {
      await rename(directory, published);
      saved = published;
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw error;
      const matches = async () => {
        if ((await readFile(join(published, 'receipt.json'), 'utf8')) !== contents) return false;
        for (const entry of [index, ...files]) {
          if (entry.file === null) continue;
          const file = join(published, entry.file);
          const stat = await regularFile(file);
          if (
            !stat ||
            stat.size !== entry.bytes ||
            (await readWorktreeFile(file, stat, fingerprint)).sha256 !== entry.sha256
          )
            return false;
        }
        return true;
      };
      if (await matches().catch(() => false)) {
        await rm(directory, { recursive: true, force: true });
        saved = published;
      }
    }
    if (process.platform !== 'win32') {
      for (const path of [saved, root]) {
        const handle = await open(path, 'r');
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
    }
    return saved;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export const preserveTrackedWorktree = (superpipe({})('worker-worktree-recovery') as PipelineAPI)
  .input(['git', 'checkout', 'base', 'paths', 'recoveryRoot'])
  .pipe(prepareRecovery, ['checkout', 'base', 'paths', 'recoveryRoot'], 'destination')
  .pipe(saveRecovery, ['git', 'checkout', 'base', 'paths', 'destination'], 'receipt')
  .endAsync('receipt') as (
  git: GitReader,
  checkout: string,
  base: string,
  paths: readonly string[],
  recoveryRoot: string
) => Promise<string>;

async function moveRecovery(
  git: GitReader,
  { source, root }: Awaited<ReturnType<typeof privateRecoveryRoot>>
) {
  const container = await mkdtemp(join(root, 'checkout-'));
  try {
    await git.raw(['worktree', 'move', '--', source, join(container, 'worktree')]);
    return container;
  } catch (error) {
    await rmdir(container).catch(() => {});
    throw error;
  }
}

export const relocateRecoveredWorktree = (
  superpipe({})('worker-worktree-relocation') as PipelineAPI
)
  .input(['git', 'checkout', 'recoveryRoot'])
  .pipe(privateRecoveryRoot, ['checkout', 'recoveryRoot'], 'destination')
  .pipe(moveRecovery, ['git', 'destination'], 'retained')
  .endAsync('retained') as (
  git: GitReader,
  checkout: string,
  recoveryRoot: string
) => Promise<string>;

async function discardRecovery(git: GitReader, container: string) {
  await git.raw(['worktree', 'remove', '--force', '--', join(container, 'worktree')]);
  await rmdir(container).catch(() => {});
}

export const discardRelocatedWorktree = (
  superpipe({})('worker-worktree-discard-relocation') as PipelineAPI
)
  .input(['git', 'container'])
  .pipe(discardRecovery, ['git', 'container'], 'discarded')
  .endAsync('discarded') as (git: GitReader, container: string) => Promise<void>;
