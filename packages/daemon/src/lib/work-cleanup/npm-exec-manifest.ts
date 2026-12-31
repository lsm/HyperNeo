import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';

type DirectoryIdentity = { dev: bigint; uid: bigint };
const dependencyList = z.record(z.string(), z.string());
const packageManifest = z
  .object({
    dependencies: dependencyList,
    _npx: z.object({ packages: z.array(z.string()).min(1) }).strict(),
  })
  .strict();
const lockManifest = z.object({
  lockfileVersion: z.literal(3),
  packages: z.record(
    z.string(),
    z.object({
      integrity: z.string().optional(),
      dependencies: dependencyList.optional(),
    })
  ),
});
const integrity = /^sha512-([A-Za-z0-9+/]{86}==)$/;
const npmKey = /^[a-f0-9]{16}$/;
const maxManifestBytes = 1024 * 1024;

async function ownedDirectory(path: string, identity: DirectoryIdentity) {
  const stat = await lstat(path, { bigint: true });
  return (
    stat.isDirectory() &&
    stat.dev === identity.dev &&
    stat.uid === identity.uid &&
    (await realpath(path)) === path
  );
}

async function readManifest(path: string, identity: DirectoryIdentity) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.dev !== identity.dev ||
      before.uid !== identity.uid ||
      before.nlink !== 1n ||
      before.size > BigInt(maxManifestBytes)
    )
      throw new Error('Could not verify npm exec manifest identity');
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const { bytesRead } = await file.read(bytes);
    const after = await file.stat({ bigint: true });
    const current = await lstat(path, { bigint: true });
    if (
      BigInt(bytesRead) !== before.size ||
      before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs ||
      after.size !== before.size ||
      current.ino !== before.ino ||
      current.dev !== before.dev
    )
      throw new Error('npm exec manifest changed during verification');
    return JSON.parse(bytes.subarray(0, bytesRead).toString()) as unknown;
  } finally {
    await file.close();
  }
}

async function readInstallationSources(path: string, identity: DirectoryIdentity) {
  if (!(await ownedDirectory(path, identity)))
    throw new Error('Could not verify npm exec installation');
  const manifest = packageManifest.parse(await readManifest(join(path, 'package.json'), identity));
  const lock = lockManifest.parse(await readManifest(join(path, 'package-lock.json'), identity));
  const key = createHash('sha512')
    .update(manifest._npx.packages.toSorted((a, b) => a.localeCompare(b, 'en')).join('\n'))
    .digest('hex')
    .slice(0, 16);
  if (
    key !== basename(path) ||
    JSON.stringify(Object.entries(manifest.dependencies).sort()) !==
      JSON.stringify(Object.entries(lock.packages['']?.dependencies ?? {}).sort())
  )
    throw new Error('npm exec manifests disagree');
  return Object.entries(lock.packages).flatMap(([relative, pkg]) => {
    if (!relative) return [];
    const value = integrity.exec(pkg.integrity ?? '')?.[1];
    if (!value) throw new Error('npm exec package archive could not be identified');
    const hash = Buffer.from(value, 'base64').toString('hex');
    return [`_cacache/content-v2/sha512/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash.slice(4)}`];
  });
}

export async function retainedNpmExecSources(
  path: string,
  identity: DirectoryIdentity,
  signal?: AbortSignal
): Promise<Set<string> | null> {
  const cache = join(path, '_npx');
  const present = await lstat(cache).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const sources = new Set<string>();
  if (!present) return sources;
  if (!present.isDirectory() || !(await ownedDirectory(cache, identity))) return null;
  for (const entry of await readdir(cache, { withFileTypes: true })) {
    signal?.throwIfAborted();
    if (!entry.isDirectory() || !npmKey.test(entry.name)) return null;
    const files = await readInstallationSources(join(cache, entry.name), identity).catch(
      () => null
    );
    if (!files?.length) return null;
    for (const file of files) sources.add(file);
  }
  return sources;
}
