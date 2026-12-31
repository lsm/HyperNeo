import { isAbsolute, parse, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { spawnProcess } from '../runtime-spawn/index.ts';

const lookup = `
(async () => {
  const fs = require('node:fs/promises');
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const { resolve, sep } = require('node:path');
  const { directory, paths, workspace, originalRoots } = JSON.parse(input);
  const root = await fs.realpath(directory);
  const roots = [root, ...originalRoots.map(path => resolve(path))];
  const inside = path => path === workspace || roots.some(base => path === base || path.startsWith(base + sep));
  if (paths.some(path => inside(resolve(path)))) return true;
  const identities = !workspace && process.platform !== 'win32'
    ? await Promise.all(roots.map(path => fs.stat(path, { bigint: true }).catch(error => {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      return null;
    })))
    : null;
  async function sessionPath(path) {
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
  constructor() {
    super('Permission denied while checking an open session path');
  }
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
  const input = {
    directory: absolute(directory),
    paths: Array.from(paths, absolute),
    workspace,
    originalRoots: originalRoots.map(absolute),
  };
  const child = spawnProcess([process.execPath, '-e', lookup], {
    cwd: parse(cwd).root,
    env: { BUN_BE_BUN: '1' },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const exited = child.exited;
  const exchange = async () => {
    await child.stdin!.write(JSON.stringify(input));
    await child.stdin!.end();
    return Promise.all([exited, new Response(child.stdout).text()]);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new OpenSessionPathLookupTimeout('Open session path lookup timed out')),
      5_000
    );
  });
  try {
    const [code, output] = await Promise.race([exchange(), deadline]);
    if (code !== 0) {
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
