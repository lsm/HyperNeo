import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { z } from 'zod';
import { getDataDir } from '../data-dir.ts';
import type { GitReader } from '../read-git.ts';
import {
  skippedDirectories,
  workerTemporaryEnvironment,
  workerWorkKey,
  workerWorkEnvironment,
} from '../work-locations.ts';

export function missingEntry(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
}

const TS_CONFIG = 'trader/web/tsconfig.node.json';
const TS_PACKAGE = 'trader/web/package.json';
const TS_BUILD_INFO = 'trader/web/tsconfig.node.tsbuildinfo';
const oid = z.string().regex(/^[a-f0-9]{40}$/);
const pullRequests = z.array(
  z.object({
    merged_at: z.string().nullable(),
    merge_commit_sha: oid.nullable(),
    head: z.object({ sha: oid }),
    base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }),
  })
);
const execFileAsync = promisify(execFile);

export async function fetchVerificationTips(git: GitReader, remote: string, tips: string[]) {
  await git.raw([
    'fetch',
    '--quiet',
    '--no-prune',
    '--no-prune-tags',
    '--no-tags',
    '--no-write-fetch-head',
    '--no-recurse-submodules',
    '--no-auto-maintenance',
    '--refmap=',
    '--',
    remote,
    ...tips,
  ]);
}

const CLAUDE_SETTINGS = '.claude/settings.local.json';
export const WORKTREE_TRACKED_SETTINGS = 'The worktree has tracked Claude settings; kept.';
export const legacyTrackedClaudeSettings = (entry: string) => entry === ` M ${CLAUDE_SETTINGS}`;
export const untrackedClaudeSettings = (entry: string) => entry === `?? ${CLAUDE_SETTINGS}`;

export const statusWithoutClaudeSettings = (status: string): string =>
  status
    .split('\0')
    .filter((entry) => !untrackedClaudeSettings(entry) && entry !== `!! ${CLAUDE_SETTINGS}`)
    .join('\0');

export function generatedWorktreePaths(
  status: string,
  hasTsProject: boolean,
  exclusive = false
): string[] | null {
  const paths: string[] = [];
  for (const entry of status.split('\0').filter(Boolean)) {
    const path = entry.slice(3);
    const parts = path.split('/');
    if (
      (!entry.startsWith('?? ') && !entry.startsWith('!! ')) ||
      path.includes('�') ||
      parts.some(
        (part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'
      ) ||
      (parts.at(-1) !== '.DS_Store' &&
        !(path === TS_BUILD_INFO && hasTsProject) &&
        !(exclusive && path === CLAUDE_SETTINGS))
    )
      return null;
    paths.push(path);
  }
  return paths;
}

export function hasExactSquashContent(
  checkoutTree: string,
  mergedTree: string,
  checkoutDelta: string,
  mergedDelta: string
): boolean {
  return (
    (checkoutTree !== '' && checkoutTree === mergedTree) ||
    (checkoutDelta !== '' && checkoutDelta === mergedDelta)
  );
}

function isFinderMetadata(bytes: Buffer): boolean {
  if (bytes.length < 36 || bytes.readUInt32BE(0) !== 1 || bytes.toString('latin1', 4, 8) !== 'Bud1')
    return false;
  const offset = bytes.readUInt32BE(8);
  const end = offset + 4 + bytes.readUInt32BE(12);
  if (
    offset < 32 ||
    offset % 32 ||
    offset !== bytes.readUInt32BE(16) ||
    end > bytes.length ||
    end < offset + 16
  )
    return false;
  const count = bytes.readUInt32BE(offset + 4);
  const table = offset + 12 + Math.ceil(count / 256) * 1024;
  if (!count || table + 4 > end) return false;
  const entries = bytes.readUInt32BE(table);
  for (let cursor = table + 4, index = 0; index < entries && cursor < end; index++) {
    const length = bytes[cursor++];
    if (cursor + length + 4 > end) return false;
    if (bytes.toString('latin1', cursor, cursor + length) === 'DSDB') {
      const id = bytes.readUInt32BE(cursor + length);
      if (!id || id >= count) return false;
      const address = bytes.readUInt32BE(offset + 12 + id * 4);
      const block = (address & 0xffffffe0) >>> 0;
      return block >= 32 && (address & 31) >= 5 && block + 4 + 2 ** (address & 31) <= bytes.length;
    }
    cursor += length + 4;
  }
  return false;
}

async function matchesTrackedClaudeOverlay(
  git: GitReader,
  bytes: Buffer,
  candidates: readonly Record<string, string | undefined>[],
  workerDirectory: string,
  mode: number
) {
  const fromHead = 'HEAD:' + CLAUDE_SETTINGS;
  const schema = z.object({ env: z.record(z.string(), z.unknown()).optional() }).loose();
  const working = bytes.toString('utf8');
  try {
    const size = Number((await git.raw(['cat-file', '-s', fromHead])).trim());
    if (!Number.isInteger(size) || size <= 0 || size > 2 * 1024 * 1024) return false;
    const original: unknown = JSON.parse(await git.raw(['show', fromHead]));
    const baseline = schema.parse(original);
    const matches = (env: Record<string, unknown>) =>
      working === JSON.stringify({ ...baseline, env }) ||
      working === JSON.stringify({ ...(original as typeof baseline), env });
    if (
      candidates.some((env) => {
        const patch = { ...baseline.env, ...env };
        if (matches(patch)) return true;
        if (!('HYPERNEO_EVIDENCE' in env)) return false;
        delete patch.HYPERNEO_EVIDENCE;
        return matches(patch);
      })
    )
      return true;
    if ((mode & 0o7777) !== 0o600) return false;
    const data = getDataDir();
    const env: Record<string, unknown> = {
      ...baseline.env,
      HYPERNEO_WORKTREES: join(data, 'worktrees'),
      HYPERNEO_BUILDS: join(data, 'work', 'builds', workerWorkKey(workerDirectory)),
    };
    delete env.HYPERNEO_EVIDENCE;
    return (
      bytes.equals(Buffer.from(JSON.stringify({ ...(original as typeof baseline), env }))) &&
      (await git.raw(['ls-tree', 'HEAD', '--', CLAUDE_SETTINGS])).startsWith('100644 blob ')
    );
  } catch {
    return false;
  }
}

export async function readGeneratedPaths(
  git: GitReader,
  directory: string,
  status: string,
  exclusive = false,
  job?: string,
  recoverTracked = false,
  workerDirectory = directory,
  untrackedEmptySettings: 'keep' | 'allow' | 'require' = 'keep'
) {
  if (untrackedEmptySettings === 'require' && !untrackedClaudeSettings(status.replace(/\0$/, '')))
    return null;
  const generatedStatus = recoverTracked
    ? status
        .split('\0')
        .map((entry) => (legacyTrackedClaudeSettings(entry) ? `!! ${CLAUDE_SETTINGS}` : entry))
        .join('\0')
    : status;
  const paths = generatedWorktreePaths(generatedStatus, !exclusive, exclusive);
  if (!paths?.length) return paths;
  if (paths.includes(TS_BUILD_INFO)) {
    const files = await git.raw(['ls-tree', 'HEAD', '--', TS_CONFIG, TS_PACKAGE]);
    if (files.split('\n').filter((entry) => /^100(?:644|755) blob /.test(entry)).length !== 2)
      return null;
  }
  const device = (await lstat(directory)).dev;
  for (const path of paths) {
    const parts = path.split('/');
    let absolute = directory;
    for (const [index, part] of parts.entries()) {
      absolute = join(absolute, part);
      const stat = await lstat(absolute);
      if (
        stat.dev !== device ||
        (index === parts.length - 1
          ? !stat.isFile() || stat.nlink !== 1
          : !stat.isDirectory() || !!(await lstat(join(absolute, '.git')).catch(missingEntry)))
      )
        return null;
    }
    if (exclusive) {
      const { size, mode } = await lstat(absolute);
      if (size > 2 * 1024 * 1024) return null;
      const bytes = await readFile(absolute);
      if (
        path === CLAUDE_SETTINGS &&
        bytes.toString('utf8') === '{}' &&
        status
          .split('\0')
          .some(
            (entry) =>
              entry === `!! ${CLAUDE_SETTINGS}` ||
              (untrackedEmptySettings !== 'keep' && untrackedClaudeSettings(entry))
          )
      )
        continue;
      if (untrackedEmptySettings === 'require') return null;
      const env = workerWorkEnvironment(workerDirectory, job);
      const temporary = workerTemporaryEnvironment('');
      const beforeScopedTemp = Object.fromEntries(
        Object.entries(env).filter(([key]) => !Object.hasOwn(temporary, key))
      );
      const candidates =
        path === CLAUDE_SETTINGS
          ? [
              env,
              beforeScopedTemp,
              {
                BUN_INSTALL_CACHE_DIR: env.BUN_INSTALL_CACHE_DIR,
                HYPERNEO_WORKTREES: env.HYPERNEO_WORKTREES,
                HYPERNEO_BUILDS: env.HYPERNEO_BUILDS,
                CARGO_BUILD_BUILD_DIR: env.CARGO_BUILD_BUILD_DIR,
              },
              {
                BUN_INSTALL_CACHE_DIR: env.BUN_INSTALL_CACHE_DIR,
                HYPERNEO_WORKTREES: env.HYPERNEO_WORKTREES,
                HYPERNEO_BUILDS: env.HYPERNEO_BUILDS,
              },
              { HYPERNEO_WORKTREES: env.HYPERNEO_WORKTREES, HYPERNEO_BUILDS: env.HYPERNEO_BUILDS },
            ]
          : [];
      const verified = candidates.length
        ? candidates.some((candidate) => {
            try {
              return isDeepStrictEqual(JSON.parse(bytes.toString('utf8')), { env: candidate });
            } catch {
              return false;
            }
          })
        : isFinderMetadata(bytes);
      if (
        !verified &&
        !(
          path === CLAUDE_SETTINGS &&
          recoverTracked &&
          status.split('\0').some(legacyTrackedClaudeSettings) &&
          (await matchesTrackedClaudeOverlay(git, bytes, candidates, workerDirectory, mode))
        )
      )
        return null;
    }
  }
  return paths;
}

export async function hasOnlyWorktreeFiles(
  directory: string,
  keepEmptyDirectories = false
): Promise<boolean> {
  const device = (await lstat(directory)).dev;
  for (const pending = [directory]; pending.length; ) {
    const parent = pending.pop()!;
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      const path = join(parent, entry.name);
      if (entry.name.toLowerCase() === '.git' && parent !== directory) return false;
      if (entry.isDirectory()) {
        if (
          (await lstat(path)).dev !== device ||
          (keepEmptyDirectories && !(await readdir(path)).length)
        )
          return false;
        pending.push(path);
      } else if (!entry.isFile() && !entry.isSymbolicLink()) return false;
    }
  }
  return true;
}

export async function readExpandedWorktreeHistory(
  git: GitReader,
  own: string,
  head: string,
  includeRefs = false,
  historyMode: boolean | 'retained' | 'exclusive' = false,
  archiveLocked = false,
  checkout?: string
) {
  const files = ['HEAD', 'ORIG_HEAD', 'COMMIT_EDITMSG', 'commondir', 'gitdir', 'index'];
  if (historyMode) files.push('FETCH_HEAD');
  if (historyMode && historyMode !== 'exclusive') files.push('CLAUDE_BASE');
  if (archiveLocked) files.push('locked');
  const skipped = checkout ? await skippedDirectories(checkout) : [];
  const absent = new Set<string>();
  if (skipped.length && checkout) {
    const info = join(own, 'info');
    const configuration = '[core]\n\tsparseCheckout = true\n\tsparseCheckoutCone = false\n';
    const matches = async (file: string, contents: string) => {
      const stat = await lstat(file);
      return (
        stat.isFile() &&
        stat.nlink === 1 &&
        stat.size === Buffer.byteLength(contents) &&
        (await readFile(file, 'utf8')) === contents
      );
    };
    if (
      !(await lstat(info)).isDirectory() ||
      (await readdir(info)).length !== 1 ||
      !(await matches(
        join(info, 'sparse-checkout'),
        ['/*', ...skipped.map((path) => `!/${path}`), ''].join('\n')
      )) ||
      (!(await matches(join(own, 'config.worktree'), configuration)) &&
        !(await matches(
          join(own, 'config.worktree'),
          configuration + '[index]\n\tsparse = false\n'
        )))
    )
      return null;
    files.push('config.worktree');
    for (const path of skipped) {
      await lstat(join(checkout, path.slice(0, -1))).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        absent.add(path);
      });
    }
  }
  const adminEntries = await readdir(own, { withFileTypes: true });
  const archive = 'codex-archive.config';
  if (
    historyMode === 'retained' &&
    archiveLocked &&
    checkout &&
    adminEntries.some((entry) => entry.name === archive)
  ) {
    const path = join(own, archive);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 99) return null;
    const contents = await readFile(path, 'utf8');
    const identity = createHash('sha1').update(checkout).digest('hex');
    const prefix = `[codex]\n\tarchiveid = ${identity}/`;
    if (
      !contents.startsWith(prefix) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\n$/.test(
        contents.slice(prefix.length)
      )
    )
      return null;
    files.push(archive);
  }
  if (
    adminEntries.some((entry) =>
      files.includes(entry.name)
        ? !entry.isFile()
        : !['logs', 'refs', ...(skipped.length ? ['info'] : [])].includes(entry.name) ||
          !entry.isDirectory()
    )
  )
    return null;
  const editMessage = join(own, 'COMMIT_EDITMSG');
  const savedMessage = (await lstat(editMessage).catch(missingEntry))
    ? await readFile(editMessage)
    : undefined;
  if (historyMode !== 'retained' && savedMessage) {
    const commit = await git.raw(['cat-file', 'commit', head]);
    const messageAt = commit.indexOf('\n\n');
    if (messageAt < 0 || !savedMessage.equals(Buffer.from(commit.slice(messageAt + 2))))
      return null;
  }
  const paths = await git.raw(['ls-files', '-v', '-z']);
  for (const entry of paths.split('\0')) {
    if (!entry) continue;
    if (historyMode === 'exclusive' && entry.slice(2) === CLAUDE_SETTINGS)
      return WORKTREE_TRACKED_SETTINGS;
    const excluded = skipped.find((path) => entry.startsWith(path, 2));
    if (!entry.startsWith(excluded && absent.has(excluded) ? 'S ' : 'H ')) return null;
  }
  const history = new Set([head]);
  if (historyMode) {
    for (const name of ['FETCH_HEAD', 'CLAUDE_BASE']) {
      if (!adminEntries.some((entry) => entry.name === name)) continue;
      const file = join(own, name);
      if (historyMode === 'exclusive' && (await lstat(file)).nlink !== 1) return null;
      const text = await readFile(file, 'utf8');
      for (const line of text.trimEnd().split('\n').filter(Boolean)) {
        const [commit, marker, description] = line.split('\t', 3);
        if (
          historyMode === 'exclusive' &&
          (!description || (marker !== '' && marker !== 'not-for-merge'))
        )
          return null;
        if (!oid.safeParse(commit).success) return null;
        history.add(commit);
      }
    }
  }
  for (const area of ['refs', 'logs'] as const) {
    const root = join(own, area);
    if (!(await lstat(root).catch(missingEntry))) continue;
    const files = await readdir(root, {
      recursive: includeRefs || area === 'refs',
      withFileTypes: true,
    });
    for (const entry of files) {
      if (entry.isDirectory() && (includeRefs || area === 'refs')) continue;
      if (
        !entry.isFile() ||
        entry.name.endsWith('.lock') ||
        (!includeRefs && (area === 'refs' || entry.name !== 'HEAD'))
      )
        return null;
      const text = (await readFile(join(entry.parentPath, entry.name), 'utf8')).trimEnd();
      const commits =
        area === 'refs' ? (oid.safeParse(text).success ? [text] : null) : reflogCommits(text);
      if (!commits) return null;
      for (const commit of commits) history.add(commit);
    }
  }
  const original = join(own, 'ORIG_HEAD');
  if (await lstat(original).catch(missingEntry)) {
    const commit = (await readFile(original, 'utf8')).trim();
    if (!oid.safeParse(commit).success) return null;
    history.add(commit);
  }
  if (historyMode === 'retained' && savedMessage) {
    const messages = await git.raw([
      'log',
      '--no-walk=unsorted',
      '--format=format:%B',
      '--encoding=none',
      '-z',
      ...history,
      '--',
    ]);
    if (!messages.split('\0').some((message) => savedMessage.equals(Buffer.from(message))))
      return null;
  }
  return history;
}

function reflogCommits(text: string): string[] | null {
  if (!text) return [];
  const entries = text.split('\n').map((line) => line.split(' ', 2));
  if (
    entries.some(
      (entry) => entry.length !== 2 || entry.some((commit) => !oid.safeParse(commit).success)
    )
  )
    return null;
  return entries.flat().filter((commit) => commit !== '0'.repeat(40));
}

export async function readWorkerBranchHistory(
  git: GitReader,
  common: string,
  branch: string,
  checkout?: string
) {
  const [ref, tip, worktree, symbolic] = (
    await git.raw([
      'for-each-ref',
      '--format=%(refname)%09%(objectname)%09%(worktreepath)%09%(symref)',
      branch,
    ])
  )
    .trimEnd()
    .split('\t');
  if (ref !== branch || symbolic || (worktree && worktree !== checkout)) return undefined;
  const logPath = join(common, 'logs', branch);
  const log = await lstat(logPath).catch(missingEntry);
  const commits = !log
    ? []
    : log.isFile() && (await realpath(logPath)) === logPath
      ? reflogCommits((await readFile(logPath, 'utf8')).trimEnd())
      : null;
  if (!commits || !oid.safeParse(tip).success)
    throw new Error('Could not read the worker branch history.');
  return { tip, commits: new Set([tip, ...commits]) };
}

export async function canRemoveExpandedWorktree(
  git: GitReader,
  directory: string,
  own: string,
  head: string
) {
  if (!(await hasOnlyWorktreeFiles(directory))) return false;
  const history = await readExpandedWorktreeHistory(git, own, head);
  return (
    history instanceof Set &&
    !(
      await git.raw(['rev-list', '--max-count=1', ...history, '--not', '--branches', '--tags'])
    ).trim()
  );
}

export async function headMatchesLandedSquash(git: GitReader, directory: string, head: string) {
  const origin = (await git.raw(['config', '--local', '--get-all', 'remote.origin.url'])).trim();
  const repo = origin.match(
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/
  )?.[1];
  if (!repo || !oid.safeParse(head).success) return false;
  const { stdout } = await execFileAsync(
    'gh',
    ['api', '--hostname', 'github.com', `repos/${repo}/commits/${head}/pulls`],
    { cwd: directory, timeout: 8_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } }
  );
  const matches = pullRequests
    .parse(JSON.parse(stdout))
    .filter(
      (pr) =>
        pr.merged_at &&
        pr.merge_commit_sha &&
        pr.head.sha === head &&
        pr.base.repo.full_name.toLowerCase() === repo.toLowerCase()
    );
  if (matches.length !== 1) return false;
  const [{ base, merge_commit_sha: merge }] = matches;
  if (!merge) return false;

  const baseRef = `refs/heads/${base.ref}`;
  const advertised = (await git.raw(['ls-remote', '--refs', '--', 'origin', baseRef])).trim();
  const [tip, ref] = advertised.split('\t');
  if (!oid.safeParse(tip).success || ref !== baseRef) return false;
  await fetchVerificationTips(git, 'origin', [tip]);
  const [commit, parent, extra] = (await git.raw(['rev-list', '--parents', '-n', '1', merge]))
    .trim()
    .split(' ');
  if (commit !== merge || !parent || extra) return false;
  if ((await git.raw(['merge-base', merge, tip])).trim() !== merge) return false;
  const fork = (await git.raw(['merge-base', '--all', head, parent])).trim();
  if (!oid.safeParse(fork).success) return false;
  const tree = (commit: string) => git.raw(['rev-parse', `${commit}^{tree}`]);
  const delta = (from: string, to: string) =>
    git.raw([
      '-c',
      'core.quotePath=true',
      'diff-tree',
      '--raw',
      '--no-commit-id',
      '--no-relative',
      '--no-renames',
      '--abbrev=64',
      '-r',
      from,
      to,
    ]);
  return hasExactSquashContent(
    await tree(head),
    await tree(merge),
    await delta(fork, head),
    await delta(parent, merge)
  );
}
