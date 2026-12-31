import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';

export type NpmCacheIdentity = { dev: bigint; uid: bigint };
const dependencyList = z.record(z.string(), z.string());
const packageManifest = z
  .object({
    dependencies: dependencyList,
    _npx: z.object({ packages: z.array(z.string()).min(1) }).strict(),
  })
  .strict();
const npmExecLockfile = z.object({
  lockfileVersion: z.literal(3),
  packages: z.record(
    z.string(),
    z.object({
      integrity: z.string().optional(),
      bin: dependencyList.optional(),
      dependencies: dependencyList.optional(),
    })
  ),
});
const integrity = /^sha512-([A-Za-z0-9+/]{86}==)$/;
export const npmExecKey = /^[a-f0-9]{16}$/;
const maxManifestBytes = 1024 * 1024;
const unsupportedManifestMode = 0o7777n & ~0o644n;

export async function isOwnedNpmDirectory(path: string, identity: NpmCacheIdentity) {
  const stat = await lstat(path, { bigint: true });
  return (
    stat.isDirectory() &&
    stat.dev === identity.dev &&
    stat.uid === identity.uid &&
    (await realpath(path)) === path
  );
}

export const npmOutputStamp = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

export async function readNpmCacheFile(
  path: string,
  identity: NpmCacheIdentity,
  maxBytes: number,
  acceptMode?: (mode: bigint) => boolean
) {
  const entry = await lstat(path, { bigint: true });
  if (
    !entry.isFile() ||
    entry.dev !== identity.dev ||
    entry.uid !== identity.uid ||
    entry.nlink !== 1n ||
    entry.size > BigInt(maxBytes) ||
    (acceptMode && !acceptMode(entry.mode & 0o7777n)) ||
    (await realpath(path)) !== path
  )
    throw new Error('Unverified npm cache file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    const stamp = npmOutputStamp(before);
    if (before.nlink !== 1n || stamp !== npmOutputStamp(entry))
      throw new Error('npm cache file changed before verification');
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const { bytesRead } = await file.read(bytes);
    const after = await file.stat({ bigint: true });
    const current = await lstat(path, { bigint: true });
    if (
      BigInt(bytesRead) !== before.size ||
      after.nlink !== 1n ||
      current.nlink !== 1n ||
      npmOutputStamp(after) !== stamp ||
      npmOutputStamp(current) !== stamp
    )
      throw new Error('npm cache file changed during verification');
    return { bytes: bytes.subarray(0, bytesRead), stamp };
  } finally {
    await file.close();
  }
}

async function readManifest(path: string, identity: NpmCacheIdentity) {
  const { bytes, stamp } = await readNpmCacheFile(
    path,
    identity,
    maxManifestBytes,
    (mode) => (mode & unsupportedManifestMode) === 0n
  );
  const source = bytes.toString();
  const json: unknown = JSON.parse(source);
  if (source !== JSON.stringify(json, null, 2) + '\n')
    throw new Error('npm exec metadata was reformatted');
  return { json, stamp };
}

export async function readVerifiedNpmExecRecords(path: string, identity: NpmCacheIdentity) {
  const modules = join(path, 'node_modules');
  if (
    !(await isOwnedNpmDirectory(path, identity)) ||
    !(await isOwnedNpmDirectory(modules, identity))
  )
    throw new Error('Could not verify npm exec installation');
  const packageFile = join(path, 'package.json');
  const visibleLock = join(path, 'package-lock.json');
  const hiddenLock = join(modules, '.package-lock.json');
  const manifest = await readManifest(packageFile, identity);
  const visible = await readManifest(visibleLock, identity);
  const hidden = await readManifest(hiddenLock, identity);
  const lock = verifiedNpmExecManifest(basename(path), manifest.json, visible.json);
  const { packages, ...header } = visible.json as { packages: Record<string, unknown> };
  const { '': root, ...installedPackages } = packages;
  if (
    !root ||
    Object.keys(header).some(
      (name) => !['name', 'version', 'lockfileVersion', 'requires'].includes(name)
    ) ||
    !isDeepStrictEqual(hidden.json, { ...header, packages: installedPackages })
  )
    throw new Error('npm exec lockfile copies disagree');
  return {
    lock,
    files: new Map([
      [packageFile, manifest.stamp],
      [visibleLock, visible.stamp],
      [hiddenLock, hidden.stamp],
    ]),
  };
}

async function readInstallationSources(path: string, identity: NpmCacheIdentity) {
  const { lock } = await readVerifiedNpmExecRecords(path, identity);
  return Object.entries(lock.packages).flatMap(([relative, entry]) =>
    relative ? [npmArchiveIdentity(entry.integrity).relative] : []
  );
}

function verifiedNpmExecManifest(name: string, contents: unknown, lockContents: unknown) {
  const manifest = packageManifest.parse(contents);
  const lock = npmExecLockfile.parse(lockContents);
  const key = createHash('sha512')
    .update(manifest._npx.packages.toSorted((a, b) => a.localeCompare(b, 'en')).join('\n'))
    .digest('hex')
    .slice(0, 16);
  if (
    key !== name ||
    JSON.stringify(Object.entries(manifest.dependencies).sort()) !==
      JSON.stringify(Object.entries(lock.packages['']?.dependencies ?? {}).sort())
  )
    throw new Error('npm exec manifests disagree');
  return lock;
}

export function npmArchiveIdentity(value?: string) {
  const expected = integrity.exec(value ?? '')?.[1];
  if (!expected) throw new Error('npm exec package archive could not be identified');
  const hash = Buffer.from(expected, 'base64').toString('hex');
  return {
    expected,
    relative: `_cacache/content-v2/sha512/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash.slice(4)}`,
  };
}

export async function retainedNpmExecSources(
  path: string,
  identity: NpmCacheIdentity,
  signal?: AbortSignal
): Promise<Set<string> | null> {
  const cache = join(path, '_npx');
  const present = await lstat(cache).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const sources = new Set<string>();
  if (!present) return sources;
  if (!present.isDirectory() || !(await isOwnedNpmDirectory(cache, identity))) return null;
  for (const entry of await readdir(cache, { withFileTypes: true })) {
    signal?.throwIfAborted();
    if (!entry.isDirectory() || !npmExecKey.test(entry.name)) return null;
    const files = await readInstallationSources(join(cache, entry.name), identity).catch(
      () => null
    );
    if (!files?.length) return null;
    for (const file of files) sources.add(file);
  }
  return sources;
}
