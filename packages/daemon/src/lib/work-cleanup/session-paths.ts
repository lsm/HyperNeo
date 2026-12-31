import { homedir } from 'node:os';
import { isAbsolute, join, parse, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { spawnProcess } from '../runtime-spawn/index.ts';

const lookup = `
(async () => {
  const fs = require('node:fs/promises');
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const { dirname, join, resolve, sep } = require('node:path');
  const { directory, paths, workspace, originalRoots, privateRoots } = JSON.parse(input);
  const examined = new Map();
  async function scopedPath(path) {
    if (process.platform !== 'darwin') return fs.realpath(path);
    let current = '/';
    let pending = path.split('/');
    let symlinks = 0;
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
        throw Object.assign(new Error('Out-of-scope session path'), { code: 'EACCES' });
      let observation = examined.get(next);
      if (!observation) {
        const entry = await fs.lstat(next);
        observation = {
          directory: entry.isDirectory(),
          target: entry.isSymbolicLink() ? await fs.readlink(next) : null,
        };
        examined.set(next, observation);
      }
      if (observation.target !== null) {
        if (++symlinks > 40) throw Object.assign(new Error('Too many links'), { code: 'ELOOP' });
        if (observation.target.startsWith('/')) current = '/';
        pending = observation.target.split('/').concat(pending);
      } else {
        if (!observation.directory && pending.length)
          throw Object.assign(new Error('Not a directory'), { code: 'ENOTDIR' });
        current = next;
      }
    }
    return current;
  }
  const root = await scopedPath(directory);
  function pathKey(path) {
    if (process.platform !== 'darwin') return path;
    const dataPrefix = '/System/Volumes/Data';
    if (path.startsWith(dataPrefix + '/')) path = path.slice(dataPrefix.length);
    return path.normalize('NFC').toLowerCase();
  }
  const roots = [root, ...originalRoots.map(path => resolve(path))];
  const rootKeys = roots.map(pathKey);
  const workspaceKey = workspace && pathKey(workspace);
  const inside = path => {
    const key = pathKey(path);
    return key === workspaceKey || rootKeys.some(base => key === base || key.startsWith(base + sep));
  };
  if (paths.some(path => inside(resolve(path)))) return true;
  const identities = !workspace && !['darwin', 'win32'].includes(process.platform)
    ? await Promise.all(roots.map(path => fs.stat(path, { bigint: true }).catch(error => {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      return null;
    })))
    : null;
  async function sessionPath(path) {
    if (process.platform === 'darwin') return scopedPath(path);
    if (!identities) return fs.realpath(path);
    let entry = await fs.stat(path, { bigint: true });
    if (!entry.isDirectory()) return fs.realpath(path);
    for (let current = path; ; ) {
      if (identities.some(identity => identity && entry.dev === identity.dev && entry.ino === identity.ino)) return root;
      current += '/..';
      const parent = await fs.stat(current, { bigint: true });
      if (parent.dev === entry.dev && parent.ino === entry.ino) return path;
      entry = parent;
    }
  }
  for (const path of paths) {
    try {
      if (inside(await sessionPath(path))) return true;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  return false;
})().then(found => process.stdout.write(JSON.stringify(found))).catch((error) => {
  process.exitCode = 1;
  if (typeof error.code === 'string') process.stdout.write(error.code);
});
`;

const pendingExits = new Map<Promise<number>, string>();
const MAX_PENDING_LOOKUPS = 4;

export class OpenSessionPathLookupTimeout extends Error {}

export class OpenSessionPathPermissionDenied extends Error {
  constructor(message = 'Permission denied while checking an open session path') {
    super(message);
  }
}

function macSessionPathScope() {
  if (process.platform !== 'darwin') return null;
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
  const roots = [...personal, '/Volumes', '/Network'].flatMap((path) => [
    path,
    '/System/Volumes/Data' + path,
  ]);
  const profileRules = roots.map((root) => {
    const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return '(regex #' + JSON.stringify('^' + escaped + '(/|$)') + ')';
  });
  const foldedRoots = roots.map((path) => path.normalize('NFC').toLowerCase());
  return {
    roots: foldedRoots,
    profile: '(version 1) (allow default) (deny file-read* ' + profileRules.join(' ') + ')',
    restricted(path: string) {
      const absolute = resolve(path).normalize('NFC').toLowerCase();
      return foldedRoots.some((root) => absolute === root || absolute.startsWith(root + '/'));
    },
  };
}

export async function hasSessionReference(
  directory: string,
  paths: Set<string>,
  workspace?: string,
  originalRoots: readonly string[] = []
) {
  const cwd = process.cwd();
  const absolute = (path: string) => (isAbsolute(path) ? path : cwd + sep + path);
  const scope = absolute(originalRoots.at(-1) ?? directory);
  if ([...pendingExits.values()].includes(scope))
    throw new OpenSessionPathLookupTimeout(
      'The session path lookup for this directory is still exiting.'
    );
  if (pendingExits.size >= MAX_PENDING_LOOKUPS)
    throw new OpenSessionPathLookupTimeout('Too many session path lookups are still exiting.');
  const macScope = macSessionPathScope();
  const input = {
    privateRoots: macScope?.roots ?? [],
    directory: absolute(directory),
    paths: Array.from(paths, absolute),
    workspace,
    originalRoots: originalRoots.map(absolute),
  };
  const command = [process.execPath, '-e', lookup];
  if (macScope) {
    if ([input.directory, ...input.paths, ...input.originalRoots].some(macScope.restricted))
      throw new OpenSessionPathPermissionDenied();
    command.unshift('/usr/bin/sandbox-exec', '-p', macScope.profile);
  }
  const protectionUnavailable = () =>
    new OpenSessionPathPermissionDenied('The macOS session path protection could not start.');
  let child: ReturnType<typeof spawnProcess>;
  try {
    child = spawnProcess(command, {
      cwd: parse(cwd).root,
      env: { BUN_BE_BUN: '1' },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: macScope ? 'pipe' : 'ignore',
    });
  } catch (error) {
    if (macScope) throw protectionUnavailable();
    throw error;
  }
  const exited = child.exited;
  const sendInput = async () => {
    await child.stdin!.write(JSON.stringify(input));
    await child.stdin!.end();
  };
  const exchange = Promise.all([
    exited,
    new Response(child.stdout).text(),
    macScope ? new Response(child.stderr).text() : Promise.resolve(''),
    sendInput().then(
      () => false,
      () => true
    ),
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new OpenSessionPathLookupTimeout('Open session path lookup timed out')),
      5_000
    );
  });
  try {
    const [code, output, stderr, inputFailed] = await Promise.race([exchange, deadline]);
    if (code !== 0 || inputFailed) {
      if (macScope && code !== 0 && stderr.startsWith('sandbox-exec:'))
        throw protectionUnavailable();
      if (output === 'EACCES' || output === 'EPERM') throw new OpenSessionPathPermissionDenied();
      const detail = /^E[A-Z0-9_]{1,31}$/.test(output) ? `: ${output}` : '';
      throw new Error(`Could not resolve open session paths${detail}`);
    }
    return z.boolean().parse(JSON.parse(output));
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) {
      pendingExits.set(exited, scope);
      const confirmed = exited.then(() => pendingExits.delete(exited));
      child.kill('SIGKILL');
      await Promise.race([confirmed, delay(500, false, { ref: false })]);
    }
  }
}
