import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { workerRoot } from '../../../data-dir.ts';
import { buildGitHubLookupEnv } from '../../../github/gh-lookup-helpers.ts';
import { Logger } from '../../../logger.ts';
import { spawnInWorker } from '../../../runtime-spawn/index.ts';
import type { NeoAttentionEvent } from '../../attention/decide.ts';
import { getNeoReadCheckoutPath } from './read-checkout-path.ts';

type Repository = { owner: string; repo: string };
type Head = { branch: string; sha: string };
type Inspection = { at: number; warning?: { text: string; since: number } };
const Metadata = z.object({ default_branch: z.string().min(1) });
const Ref = z.object({ object: z.object({ sha: z.string().regex(/^[a-f\d]{40}$/i) }) });
const log = new Logger('neo-read-checkout');
const INSPECT_INTERVAL_MS = 30 * 60_000;
const TRANSFER_TIMEOUT_MS = 5 * 60_000;
const CLONE_STAGING_PREFIX = '.neo-read-clone-';
const PACK_LIMIT = 50;
const GIB = 1024 ** 3;
const SIZE_LIMIT_GIB = 32;
const exec = promisify(execFile);

async function runCheckoutCommand(path: string, args: string[], timeoutMs = 30_000) {
  const windows = process.platform === 'win32';
  const child = spawnInWorker(args, {
    cwd: path,
    detached: !windows,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...buildGitHubLookupEnv(), GIT_TERMINAL_PROMPT: '0' },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (!child.pid) {
      child.kill('SIGKILL');
      return;
    }
    if (windows) {
      const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      void exec(taskkill, ['/pid', String(child.pid), '/t', '/f'], {
        timeout: 5000,
        windowsHide: true,
      }).catch(() => child.kill('SIGKILL'));
      return;
    }
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (timedOut) throw new Error(`${args[0]} timed out after ${timeoutMs / 1000}s`);
    if (code !== 0) throw new Error(stderr.trim() || `${args[0]} exited with code ${code}`);
    return stdout.trim();
  } finally {
    clearTimeout(timer);
  }
}

async function checkoutSize(path: string): Promise<number> {
  const entry = await lstat(path);
  let bytes = entry.blocks >= 0 ? entry.blocks * 512 : entry.size;
  if (entry.isDirectory()) {
    for (const name of await readdir(path)) bytes += await checkoutSize(join(path, name));
  }
  return bytes;
}

function gitAt(path: string, args: string[], timeoutMs?: number) {
  return runCheckoutCommand(
    path,
    ['git', '-c', 'core.hooksPath=/dev/null', '-c', `core.worktree=${path}`, ...args],
    timeoutMs
  );
}

function lstatIfPresent(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

async function removeAbandonedClones(parent: string, staleBefore: number) {
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(CLONE_STAGING_PREFIX)) continue;
    if (!/^[a-z0-9]{6}$/i.test(entry.name.slice(CLONE_STAGING_PREFIX.length))) continue;
    const staging = join(parent, entry.name);
    const stats = await lstatIfPresent(staging);
    if (stats?.isDirectory() && stats.mtimeMs < staleBefore) {
      await rm(staging, { recursive: true, force: true }).catch((error) =>
        log.warn('Could not remove abandoned read checkout clone', error)
      );
    }
  }
}

async function packFiles(path: string) {
  return (await readdir(path, { withFileTypes: true })).filter((entry) => entry.isFile());
}

async function removeTemporaryPacks(path: string, remove: (name: string) => Promise<boolean>) {
  for (const { name } of await packFiles(path)) {
    if (name.startsWith('tmp_pack_') && (await remove(name)))
      await rm(join(path, name), { force: true });
  }
}

async function fetchReadCheckout(path: string, packs: string, ref: string, head: Head) {
  const previousPacks = new Set((await packFiles(packs)).map((entry) => entry.name));
  try {
    await gitAt(
      path,
      [
        'fetch',
        '--no-auto-maintenance',
        '--no-tags',
        'origin',
        `+refs/heads/${head.branch}:${ref}`,
      ],
      TRANSFER_TIMEOUT_MS
    );
  } catch (error) {
    await removeTemporaryPacks(packs, async (name) => !previousPacks.has(name));
    throw error;
  }
}

async function readDefaultHead(repository: Repository, request: typeof fetch) {
  const base = `https://api.github.com/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
  const metadata = await request(base);
  if (!metadata.ok) throw new Error(`repository metadata HTTP ${metadata.status}`);
  const branch = Metadata.parse(await metadata.json()).default_branch;
  const ref = await request(`${base}/git/ref/heads/${encodeURIComponent(branch)}`);
  if (!ref.ok) throw new Error(`default branch HTTP ${ref.status}`);
  return { branch, sha: Ref.parse(await ref.json()).object.sha };
}

export function createNeoReadCheckoutSync(
  attend: (event: NeoAttentionEvent) => Promise<unknown>,
  workers = workerRoot()
) {
  const heads = new Map<string, string>();
  const inspections = new Map<string, Inspection>();
  const reportSize = async (
    repository: Repository,
    warning: NonNullable<Inspection['warning']>
  ) => {
    const repo = `${repository.owner}/${repository.repo}`.toLowerCase();
    const { text, since } = warning;
    await attend({
      kind: 'coding.read_checkout_size',
      subject: { type: 'repo', id: repo },
      since,
      identityText: 'Read checkout above disk warning threshold',
      facts: { text: `${repo}: ${text}` },
    }).catch((error) =>
      log.warn('Read checkout size warning could not reach Neo', { repo, error })
    );
  };
  return (superpipe({})('neo-read-checkout-sync') as PipelineAPI)
    .input(['repository', 'request'])
    .pipe(
      (repository: Repository) =>
        getNeoReadCheckoutPath(repository.owner, repository.repo, workers),
      'repository',
      'path'
    )
    .pipe(readDefaultHead, ['repository', 'request'], 'head')
    .pipe(
      async (repository: Repository, path: string, head: Head) => {
        const key = `${head.branch}:${head.sha}`;
        const checkout = await lstatIfPresent(path);
        const exists = checkout !== undefined;
        if (checkout && !checkout.isDirectory())
          throw new Error('Neo read checkout must be a standalone directory with its own .git');
        const refresh = !exists || heads.get(path) !== key;
        const previous = inspections.get(path);
        const inspect = !exists || !previous || Date.now() - previous.at >= INSPECT_INTERVAL_MS;
        if (!refresh && !inspect) {
          if (previous.warning) {
            await reportSize(repository, previous.warning);
            throw new Error(previous.warning.text);
          }
          return path;
        }
        const parent = dirname(path);
        if (!exists) await mkdir(parent, { recursive: true });
        if ((await realpath(parent)) !== join(await realpath(workers), relative(workers, parent)))
          throw new Error('Neo read checkout must be inside its managed directory');
        if (inspect) await removeAbandonedClones(parent, Date.now() - INSPECT_INTERVAL_MS);
        if (!exists) {
          const staging = await mkdtemp(join(parent, CLONE_STAGING_PREFIX));
          try {
            await gitAt(
              parent,
              [
                'clone',
                '--no-checkout',
                '--single-branch',
                '--no-tags',
                '--',
                `git@github.com:${repository.owner}/${repository.repo}.git`,
                staging,
              ],
              TRANSFER_TIMEOUT_MS
            );
            await rename(staging, path);
          } finally {
            await rm(staging, { recursive: true, force: true });
          }
        }
        const gitDir = join(path, '.git');
        const objects = join(gitDir, 'objects');
        const packs = join(objects, 'pack');
        for (const directory of [gitDir, objects, packs]) {
          if (!(await lstat(directory)).isDirectory())
            throw new Error('Neo read checkout must be a standalone directory with its own .git');
        }
        const staleBefore = Date.now() - INSPECT_INTERVAL_MS;
        await removeTemporaryPacks(packs, async (name) => {
          const file = await lstat(join(packs, name));
          return file.mtimeMs < staleBefore;
        });
        let warning = previous?.warning;
        if (inspect) {
          const size = await checkoutSize(path).catch((error) => {
            log.warn('Could not measure read checkout disk usage', {
              owner: repository.owner,
              repo: repository.repo,
              error,
            });
          });
          const at = Date.now();
          if (size !== undefined) {
            warning =
              size >= SIZE_LIMIT_GIB * GIB
                ? {
                    text: `Read checkout uses ${(size / GIB).toFixed(1)} GiB of disk space (warning threshold ${SIZE_LIMIT_GIB} GiB)`,
                    since: previous?.warning?.since ?? at,
                  }
                : undefined;
          }
          inspections.set(path, { at, warning });
          if (warning && !previous?.warning)
            log.warn(warning.text, { owner: repository.owner, repo: repository.repo });
        }
        if (warning) await reportSize(repository, warning);
        const count = (await packFiles(packs)).filter((entry) =>
          entry.name.endsWith('.pack')
        ).length;
        if (count > PACK_LIMIT)
          await gitAt(path, ['repack', '-qd', '--geometric=2', '--threads=1'], TRANSFER_TIMEOUT_MS);
        if (refresh) {
          const ref = `refs/remotes/origin/${head.branch}`;
          const localSha = await gitAt(path, [
            'rev-parse',
            '--verify',
            '--quiet',
            `${ref}^{commit}`,
          ]).catch(() => '');
          if (localSha !== head.sha) await fetchReadCheckout(path, packs, ref, head);
          await gitAt(path, ['checkout', '--detach', ref]);
          heads.set(path, key);
        }
        if (warning) throw new Error(warning.text);
        return path;
      },
      ['repository', 'path', 'head'],
      'path'
    )
    .endAsync('path') as (repository: Repository, request: typeof fetch) => Promise<string>;
}
