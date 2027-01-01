import { isAbsolute, parse, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { WorkRef } from '../drivers/types.ts';
import { spawnProcess } from '../runtime-spawn/index.ts';
import { macCleanupPrivateRoots, resolveMacCleanupPath } from './path-scope.ts';

const lookup = `
(async () => {
  const fs = require('node:fs/promises');
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const { dirname, join, resolve, sep } = require('node:path');
  const { directory, paths, workspace, originalRoots, privateRoots } = JSON.parse(input);
  const examined = new Map();
  const resolveScopedPath = ${resolveMacCleanupPath.toString()};
  function scopedPath(path) {
    if (process.platform !== 'darwin') return fs.realpath(path);
    return resolveScopedPath(path, privateRoots, async (next) => {
      const cached = examined.get(next);
      if (cached) return cached;
      const entry = await fs.lstat(next);
      const value = {
        directory: entry.isDirectory(),
        target: entry.isSymbolicLink() ? await fs.readlink(next) : null,
      };
      examined.set(next, value);
      return value;
    }, dirname, join);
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
  for (const [index, path] of paths.entries()) {
    try {
      if (inside(await sessionPath(path))) return true;
    } catch (error) {
      if (['EACCES', 'EPERM'].includes(error.code)) error.sessionIndex = index;
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  return false;
})().then(found => process.stdout.write(JSON.stringify(found))).catch((error) => {
  process.exitCode = 1;
  if (typeof error.code === 'string') {
    const index = error.sessionIndex;
    process.stdout.write(error.code + (index === undefined ? '' : ':' + index));
  }
});
`;

const pendingExits = new Map<Promise<number>, string>();
const MAX_PENDING_LOOKUPS = 4;

export class OpenSessionPathLookupTimeout extends Error {}

export class OpenSessionPathPermissionDenied extends Error {
  constructor(
    message = 'Permission denied while checking an open session path',
    readonly session?: WorkRef
  ) {
    super(message);
  }
}

function macSessionPathScope() {
  if (process.platform !== 'darwin') return null;
  const roots = macCleanupPrivateRoots();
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
  paths: ReadonlySet<string> | ReadonlyMap<string, WorkRef>,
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
  const sessionPaths = [...paths.keys()];
  const denied = (index: number) =>
    new OpenSessionPathPermissionDenied(
      undefined,
      'get' in paths ? paths.get(sessionPaths[index]) : undefined
    );
  const input = {
    privateRoots: macScope?.roots ?? [],
    directory: absolute(directory),
    paths: sessionPaths.map(absolute),
    workspace,
    originalRoots: originalRoots.map(absolute),
  };
  const command = [process.execPath, '-e', lookup];
  if (macScope) {
    if ([input.directory, ...input.originalRoots].some(macScope.restricted))
      throw new OpenSessionPathPermissionDenied();
    const restricted = input.paths.findIndex(macScope.restricted);
    if (restricted !== -1) throw denied(restricted);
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
      const permission = /^(?:EACCES|EPERM)(?::([0-9]+))?$/.exec(output);
      if (permission) throw denied(Number(permission[1]));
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
