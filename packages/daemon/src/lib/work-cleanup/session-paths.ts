import { isAbsolute, parse, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { spawnProcess } from '../runtime-spawn/index.ts';

const lookup = `
(async () => {
  const fs = require('node:fs/promises');
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const { dirname, normalize } = require('node:path');
  const { directory, paths, checkoutOnly } = JSON.parse(input);
  const root = await fs.realpath(directory);
  const identity = checkoutOnly && process.platform === 'darwin' && await fs.lstat(root, { bigint: true });
  async function sessionPath(path) {
    if (!identity || normalize(path) !== path || path.endsWith('/')) return fs.realpath(path);
    for (let current = path; ; current = dirname(current)) {
      const entry = await fs.lstat(current, { bigint: true });
      if (entry.isSymbolicLink()) return fs.realpath(path);
      if (entry.dev === identity.dev && entry.ino === identity.ino) return root;
      if (current === dirname(current)) return path;
    }
  }
  const resolved = [root];
  for (const path of paths) {
    try {
      resolved.push(await sessionPath(path));
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      resolved.push(null);
    }
  }
  process.stdout.write(JSON.stringify(resolved));
})().catch((error) => {
  process.exitCode = 1;
  if (typeof error.code === 'string') process.stdout.write(error.code);
});
`;

const pendingExits = new Set<Promise<number>>();

export async function resolveSessionPaths(
  directory: string,
  paths: Set<string>,
  checkoutOnly: boolean
) {
  if (pendingExits.size) throw new Error('Previous open session path lookup has not exited');
  const cwd = process.cwd();
  const absolute = (path: string) => (isAbsolute(path) ? path : cwd + sep + path);
  const input = {
    directory: absolute(directory),
    paths: Array.from(paths, absolute),
    checkoutOnly,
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
    timer = setTimeout(() => reject(new Error('Open session path lookup timed out')), 5_000);
  });
  try {
    const [code, output] = await Promise.race([exchange(), deadline]);
    if (code !== 0) {
      const detail = /^E[A-Z0-9_]{1,31}$/.test(output) ? `: ${output}` : '';
      throw new Error(`Could not resolve open session paths${detail}`);
    }
    const [root, ...sessions] = z
      .tuple([z.string()])
      .rest(z.string().nullable())
      .parse(JSON.parse(output));
    if (sessions.length !== paths.size) throw new Error('Incomplete open session path lookup');
    return { root, sessions };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) {
      pendingExits.add(exited);
      const confirmed = exited.then(() => pendingExits.delete(exited));
      child.kill('SIGKILL');
      await Promise.race([confirmed, delay(500, false, { ref: false })]);
    }
  }
}
