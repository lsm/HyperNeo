import { createHash } from 'node:crypto';
import { lstat, readdir, readlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { Parser } from 'tar';
import {
  isOwnedNpmDirectory,
  npmArchiveIdentity,
  npmExecKey,
  npmOutputStamp,
  readNpmCacheFile,
  readVerifiedNpmExecRecords,
  type NpmCacheIdentity,
} from './npm-exec-manifest.ts';

const maxArchiveBytes = 32 * 1024 * 1024;
const maxUnpackedBytes = 64 * 1024 * 1024;
const decompress = promisify(gunzip);
const protectedName =
  /^(?:\.git|\.ssh|\.aws|\.gnupg|\.npmrc|\.netrc|\.pypirc|\.env(?:\..*)?|credentials\.json|auth\.json|token\.json|authorized_keys|known_hosts|id_rsa|id_ed25519)$|\.(?:pem|key|p12|pfx)$/i;
const packagePath =
  /^node_modules\/(?:@[\w.-]+\/)?[\w.-]+(?:\/node_modules\/(?:@[\w.-]+\/)?[\w.-]+)*$/;

type Entries = { files: Map<string, string>; directories: string[] };
type PackedFile = { digest: string; mode: number };

async function verifyDirectories(root: string, directory: string, identity: NpmCacheIdentity) {
  let current = root;
  for (const part of relative(root, directory).split(sep).filter(Boolean)) {
    if (part === '..') throw new Error('npm cache directory escapes its root');
    current = join(current, part);
    if (!(await isOwnedNpmDirectory(current, identity)))
      throw new Error('unverified npm cache subdirectory');
  }
}

async function fileBytes(
  path: string,
  identity: NpmCacheIdentity,
  files?: Map<string, string>,
  mode?: number
) {
  const { bytes, stamp } = await readNpmCacheFile(
    path,
    identity,
    maxArchiveBytes,
    mode === undefined ? undefined : (observed) => observed === BigInt(mode)
  );
  files?.set(path, stamp);
  return bytes;
}

async function archiveFiles(bytes: Buffer) {
  const parser = new Parser({ strict: true });
  parser.push(await decompress(bytes, { maxOutputLength: maxUnpackedBytes }));
  parser.end();
  const files = new Map<string, PackedFile>();
  const directories = new Set<string>();
  let current: { key: string; mode: number; hash: ReturnType<typeof createHash> } | undefined;
  for (let event = parser.next(); event; event = parser.next()) {
    if (event.type === 'entry') {
      const name = event.entry.path.replace(/^\.\//, '').replace(/\/$/, '');
      if (name !== 'package' && !name.startsWith('package/'))
        throw new Error('unexpected npm archive root');
      const parts = name.split('/').filter((part) => part && part !== '.');
      if (parts.some((part) => part === '..' || part.includes('\\') || protectedName.test(part)))
        throw new Error('protected npm archive member');
      const isDirectory = event.entry.type === 'Directory';
      for (let i = 2; i <= parts.length - Number(!isDirectory); i++)
        directories.add(parts.slice(1, i).join('/'));
      if (!isDirectory) {
        if (event.entry.type !== 'File' || parts.length < 2 || event.entry.mode === undefined)
          throw new Error('unverified npm archive member');
        current = {
          key: parts.slice(1).join('/'),
          mode: event.entry.mode,
          hash: createHash('sha256'),
        };
      }
    } else if (event.type === 'body') {
      current?.hash.update(event.data);
    } else if (event.type === 'entryEnd' && current) {
      files.set(current.key, { digest: current.hash.digest('hex'), mode: current.mode });
      current = undefined;
    }
  }
  return { files, directories };
}

async function readPackageArchive(npm: string, integrity: string, identity: NpmCacheIdentity) {
  const { expected, relative } = npmArchiveIdentity(integrity);
  const archive = join(npm, relative);
  await verifyDirectories(npm, dirname(archive), identity);
  const compressed = await fileBytes(archive, identity);
  if (createHash('sha512').update(compressed).digest('base64') !== expected)
    throw new Error('npm archive integrity mismatch');
  return archiveFiles(compressed);
}

async function inspectInstall(
  path: string,
  npm: string,
  identity: NpmCacheIdentity,
  signal?: AbortSignal
) {
  const { lock, files } = await readVerifiedNpmExecRecords(path, identity);
  const metadata = new Set(files.keys());
  const collected: Entries = { files, directories: [] };
  const expectedFiles = new Map<string, PackedFile>();
  const expectedDirectories = new Set<string>();
  const linkTargets = new Map<string, Set<string>>();
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!key) continue;
    signal?.throwIfAborted();
    if (
      !packagePath.test(key) ||
      key.split('/').some((part) => part === '.' || part === '..') ||
      !entry.integrity
    )
      throw new Error('unverified npm package in lockfile');
    const root = join(path, key);
    const archive = await readPackageArchive(npm, entry.integrity, identity);
    if (!archive.files.size) throw new Error('empty npm archive');
    for (let folder = root; folder !== path; folder = dirname(folder))
      expectedDirectories.add(folder);
    for (const relative of archive.directories) expectedDirectories.add(join(root, relative));
    const binaries = new Set(Object.values(entry.bin ?? {}).map((target) => resolve(root, target)));
    for (const [relative, file] of archive.files) {
      const destination = join(root, relative);
      const executable = binaries.has(destination) ? 0o111 : 0;
      expectedFiles.set(destination, {
        digest: file.digest,
        mode: (file.mode | 0o666 | executable) & 0o755,
      });
    }
    const scope = join(
      path,
      key.slice(0, key.lastIndexOf('node_modules/') + 'node_modules'.length),
      '.bin'
    );
    for (const [name, target] of Object.entries(entry.bin ?? {})) {
      const link = join(scope, name);
      if (dirname(link) !== scope || isAbsolute(target) || target.split(/[\\/]/).includes('..'))
        throw new Error('unverified npm binary link');
      expectedDirectories.add(scope);
      const destinations = linkTargets.get(link) ?? new Set<string>();
      destinations.add(resolve(root, target));
      linkTargets.set(link, destinations);
    }
  }
  if (!expectedFiles.size) throw new Error('npm installation has no verified packages');
  const pending = [path];
  const shims = [];
  for (const directory of pending) {
    signal?.throwIfAborted();
    if (!(await isOwnedNpmDirectory(directory, identity)))
      throw new Error('unverified npm directory');
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const child = join(directory, item.name);
      if (item.isDirectory() && expectedDirectories.has(child)) {
        pending.push(child);
      } else if (item.isFile() && expectedFiles.has(child)) {
        const expected = expectedFiles.get(child)!;
        const digest = createHash('sha256')
          .update(await fileBytes(child, identity, collected.files, expected.mode))
          .digest('hex');
        if (digest !== expected.digest) throw new Error('npm package file differs from cache');
        expectedFiles.delete(child);
      } else if (item.isSymbolicLink() && linkTargets.has(child)) {
        shims.push(child);
      } else if (!item.isFile() || !metadata.delete(child)) {
        throw new Error('unrecognized npm installation entry');
      }
    }
  }
  for (const link of shims) {
    const stat = await lstat(link, { bigint: true });
    if (
      !stat.isSymbolicLink() ||
      stat.dev !== identity.dev ||
      stat.uid !== identity.uid ||
      stat.nlink !== 1n
    )
      throw new Error('unverified npm executable link');
    const target = await readlink(link);
    const destination = resolve(dirname(link), target);
    if (
      isAbsolute(target) ||
      !linkTargets.get(link)?.has(destination) ||
      !collected.files.has(destination)
    )
      throw new Error('npm executable link escapes its verified package');
    collected.files.set(link, npmOutputStamp(stat));
  }
  if (expectedFiles.size || shims.length !== linkTargets.size || metadata.size)
    throw new Error('installed npm package differs from archive');
  collected.directories = pending.reverse();
  return collected;
}

export async function inspectNpmExecOutputs(
  npm: string,
  identity: NpmCacheIdentity,
  signal?: AbortSignal
) {
  const cache = join(npm, '_npx');
  const info = await lstat(cache, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const result = {
    kept: false,
    files: new Map<string, string>(),
    directories: [] as string[],
  };
  if (!info) return result;
  if (!info.isDirectory() || !(await isOwnedNpmDirectory(cache, identity)))
    return { ...result, kept: true };
  for (const entry of await readdir(cache, { withFileTypes: true })) {
    signal?.throwIfAborted();
    if (!entry.isDirectory() || !npmExecKey.test(entry.name)) {
      result.kept = true;
      continue;
    }
    const verified = await inspectInstall(join(cache, entry.name), npm, identity, signal).catch(
      () => null
    );
    signal?.throwIfAborted();
    if (!verified) {
      result.kept = true;
      continue;
    }
    for (const [file, metadata] of verified.files) result.files.set(file, metadata);
    result.directories.push(...verified.directories);
  }
  if (!result.kept) result.directories.push(cache);
  return result;
}
