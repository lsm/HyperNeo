import { lstat, readlink, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';

export function macCleanupPrivateRoots() {
  const personal = [
    'Desktop',
    'Documents',
    'Downloads',
    'Movies',
    'Music',
    'Pictures',
    'Library/CloudStorage',
    'Library/Mobile Documents',
  ].map((path) => join(homedir(), path));
  return [...personal, '/Volumes', '/Network'].flatMap((path) => [
    path,
    '/System/Volumes/Data' + path,
  ]);
}

type InspectPath = (path: string) => Promise<{ directory: boolean; target: string | null }>;

export async function resolveMacCleanupPath(
  path: string,
  privateRoots: readonly string[],
  inspect: InspectPath,
  dirname: (path: string) => string,
  join: (parent: string, child: string) => string
) {
  let current = '/';
  let pending = path.split('/');
  let symlinks = 0;
  if (!path.startsWith('/'))
    throw Object.assign(new Error('Cleanup scope requires an absolute path'), { code: 'EINVAL' });
  while (pending.length) {
    const part = pending.shift();
    if (!part || part === '.') continue;
    if (part === '..') {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    const folded = next.normalize('NFC').toLowerCase();
    if (privateRoots.some((root) => folded === root || folded.startsWith(root + '/')))
      throw Object.assign(new Error('Outside cleanup scope'), {
        code: 'EACCES',
        cleanupScope: true,
      });
    const { directory, target } = await inspect(next);
    if (target !== null) {
      if (++symlinks > 40) throw Object.assign(new Error('Too many links'), { code: 'ELOOP' });
      if (target.startsWith('/')) current = '/';
      pending = target.split('/').concat(pending);
    } else {
      if (!directory && pending.length)
        throw Object.assign(new Error('Not a directory'), { code: 'ENOTDIR' });
      current = next;
    }
  }
  return current;
}

export async function scopedCleanupPath(path: string) {
  if (process.platform !== 'darwin') return realpath(path);
  const roots = macCleanupPrivateRoots().map((root) => root.normalize('NFC').toLowerCase());
  return resolveMacCleanupPath(
    isAbsolute(path) ? path : process.cwd() + sep + path,
    roots,
    async (next) => {
      const entry = await lstat(next);
      return {
        directory: entry.isDirectory(),
        target: entry.isSymbolicLink() ? await readlink(next) : null,
      };
    },
    dirname,
    join
  );
}

export function outsideCleanupScope(error: unknown) {
  return error instanceof Error && 'cleanupScope' in error && error.cleanupScope === true;
}
