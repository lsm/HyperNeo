import { execFile } from 'node:child_process';
import {
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import superpipe, { type PipelineAPI } from 'superpipe';
import { getDataDir } from '../data-dir.ts';
import { unverifiedWorkerIdentity, workerFileIdentity } from '../worker-file-identity.ts';
import { Logger } from '../logger.ts';
import { gitOutputHasRecordPrefix, type GitReader, gitReader, readGit } from '../read-git.ts';
import type { SpawnFn } from '../runtime-spawn/index.ts';
import {
  parseSkippedDirectories,
  parseSparseRecord,
  pendingSparseRecord,
  skippedDirectories,
  sparseCheckoutIds,
  sparseRecord,
  workerWorkKey,
} from '../work-locations.ts';
import { exclusiveWorkerRoot } from './exclusive-worker-workspace.ts';
import type { Result, WorkArchived } from './types.ts';
import { releaseWorkerWorkFolders } from './worker-sandbox.ts';
import {
  canRemoveExpandedWorktree,
  fetchVerificationTips,
  hasOnlyWorktreeFiles,
  headMatchesLandedSquash,
  missingEntry,
  readExpandedWorktreeHistory,
  readGeneratedPaths,
  readWorkerBranchHistory,
  statusWithoutClaudeSettings,
  untrackedClaudeSettings,
  WORKTREE_TRACKED_SETTINGS,
} from './worktree-cleanup-facts.ts';

import {
  discardRelocatedWorktree,
  preserveTrackedWorktree,
  recoverableArchiveEntry,
  relocateRecoveredWorktree,
} from './worktree-recovery.ts';

const log = new Logger('work-placement');
const execFileAsync = promisify(execFile);
const REMOTE_VERIFICATION_TIMEOUT_MS = 10_000;
const KEPT_REF_PREFIX = 'refs/hyperneo/kept/';
const CODEX_ARCHIVE_LOCK = 'HyperNeo retained this worktree during Codex archive';
const codexArchiveAttempts = new Map<string, Promise<unknown>>();

async function releaseRemovedWorkerFolders(directory: string) {
  await Promise.all(
    [sparseRecord(directory), pendingSparseRecord(directory)].map((file) =>
      unlink(file).catch(absentPath)
    )
  ).catch((error) => log.warn('Kept sparse record', error));
  await releaseWorkerWorkFolders(directory).catch((error) =>
    log.warn(`Kept work folders of ${directory}:`, error)
  );
}

export interface GitCheckout {
  repo: string;
  linked: boolean;
}

export type WorkPlacement = { kind: 'in_place' } | { kind: 'worktree'; repo: string };

export function planWorkPlacement(checkout: GitCheckout | null): WorkPlacement {
  return checkout && !checkout.linked
    ? { kind: 'worktree', repo: checkout.repo }
    : { kind: 'in_place' };
}

export async function workerExclusions(folder: string) {
  const setting = await readGit(folder, [
    'config',
    '--local',
    '--default',
    '',
    '--get',
    'hyperneo.workerExclude',
  ]);
  return setting === '\n' ? [] : parseSkippedDirectories(setting.slice(0, -1));
}

async function publishExclusions(record: string, pending: string, previous?: string) {
  if (previous === undefined) {
    await link(pending, record);
    await unlink(pending).catch((error) => log.warn('Kept pending sparse record', error));
  } else {
    if ((await readFile(record, 'utf8')) !== previous) throw new Error('Worker record changed.');
    await rename(pending, record);
  }
}

async function populateWorkerCheckout(worktree: string, paths: string[], existing: string | null) {
  const checkout = existing ?? worktree;
  const file = sparseRecord(worktree);
  await mkdir(dirname(file), { recursive: true });
  const { stable, local } = await sparseCheckoutIds(checkout, true);
  const identity = stable ?? (existing ? undefined : local);
  if (!identity) throw new Error('Could not verify the worker checkout for narrowing.');
  const header = stable && stable !== local ? `${stable}\t${local}` : identity;
  const exclusions = paths.join(',');
  const contents = `${header}\n${exclusions}`;
  let published: string | undefined;
  if (existing) {
    const pending = pendingSparseRecord(worktree);
    const previous = (await skippedDirectories(worktree)).join(',');
    if (previous) {
      published = await readFile(file, 'utf8').catch(absentPath);
      const saved = parseSparseRecord(published);
      if (published !== undefined && saved?.identity !== identity)
        throw new Error('Worker record changed.');
      if (saved?.exclusions !== previous) {
        const interrupted = await readFile(pending, 'utf8');
        const applied = parseSparseRecord(interrupted);
        if (applied?.identity !== identity || applied.exclusions !== previous)
          throw new Error('Pending exclusions changed.');
        await publishExclusions(file, pending, published);
        published = interrupted;
      }
      if (previous === exclusions) return null;
    }
    const temporary = pending + '.' + crypto.randomUUID();
    try {
      await writeFile(temporary, contents, { flag: 'wx' });
      await rename(temporary, pending);
    } finally {
      await unlink(temporary).catch(absentPath);
    }
  }
  await readGit(
    checkout,
    [
      ...(existing ? ['-c', 'core.ignoreCase=false'] : []),
      'sparse-checkout',
      'set',
      '--no-cone',
      '/*',
      ...paths.map((path) => `!/${path}`),
    ],
    existing ? { timeoutMs: null } : undefined
  );
  if (!existing) await readGit(checkout, ['read-tree', '-mu', 'HEAD'], { timeoutMs: null });
  return { identity, contents, published };
}

async function recordWorkerExclusions(
  worktree: string,
  paths: string[],
  update: Awaited<ReturnType<typeof populateWorkerCheckout>>,
  existing: string | null
) {
  if (!update) return;
  const { identity, contents, published } = update;
  const record = sparseRecord(worktree);
  if (!existing) return writeFile(record, contents, { flag: 'wx' });
  const pending = pendingSparseRecord(worktree);
  try {
    await publishExclusions(record, pending, published);
  } catch (error) {
    if (published === undefined && (await sparseCheckoutIds(existing)).stable === identity) {
      await readGit(existing, ['sparse-checkout', 'set', '--no-cone', '/*'], { timeoutMs: null });
      const own = (await readGit(existing, ['rev-parse', '--absolute-git-dir'])).trim();
      const info = join(own, 'info');
      const patterns = join(info, 'sparse-checkout');
      const config = join(own, 'config.worktree');
      if (
        (await readFile(patterns, 'utf8')) === '/*\n' &&
        (await readFile(config, 'utf8')) ===
          '[core]\n\tsparseCheckout = true\n\tsparseCheckoutCone = false\n'
      ) {
        await unlink(patterns);
        await rmdir(info);
        await unlink(config);
      }
    }
    throw error;
  }
  log.info('Narrowed idle worker worktree', { directory: worktree, paths });
}

const applyWorkerExclusions = (superpipe({})('worker-checkout-exclusions') as PipelineAPI)
  .input(['worktree', 'paths', 'existing'])
  .pipe(populateWorkerCheckout, ['worktree', 'paths', 'existing'], 'update')
  .pipe(recordWorkerExclusions, ['worktree', 'paths', 'update', 'existing'], 'recorded')
  .endAsync('recorded') as (
  worktree: string,
  paths: string[],
  existing: string | null
) => Promise<void>;

export async function prepareWorkerFolder(
  folder: string,
  deps: {
    worktreesDir: string;
    newId(): string;
    gitCheckout(folder: string): Promise<GitCheckout | null>;
    spawn: SpawnFn;
  },
  inPlace = false
): Promise<Result<{ cwd: string; release(): Promise<void> }>> {
  const placement = planWorkPlacement(
    inPlace ? null : await deps.gitCheckout(folder).catch(() => null)
  );
  if (placement.kind === 'in_place')
    return { ok: true, value: { cwd: folder, release: async () => {} } };
  const worktree = join(deps.worktreesDir, deps.newId().slice(0, 8), basename(placement.repo));
  const run = async (args: string[]) => {
    const proc = deps.spawn(['git', ...args], {
      cwd: placement.repo,
      stdout: 'ignore',
      stderr: 'pipe',
    });
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    return { code, stderr: stderr.trim() };
  };
  let paths: string[] = [];
  try {
    if (await lstat(join(placement.repo, '.git')).catch(absentPath)) {
      paths = await workerExclusions(placement.repo);
    }
  } catch (error) {
    return { ok: false, reason: 'not_delivered', detail: String(error) };
  }
  const added = await run([
    'worktree',
    'add',
    '--detach',
    ...(paths.length ? ['--no-checkout'] : []),
    worktree,
    'HEAD',
  ]);
  if (added.code !== 0) {
    const head = await run(['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (head.code === 1) return { ok: true, value: { cwd: folder, release: async () => {} } };
    return {
      ok: false,
      reason: 'not_delivered',
      detail: `Could not create a worktree in ${placement.repo}: ${added.stderr}`,
    };
  }
  let recorded = false;
  const release = async () => {
    const result = await run(['worktree', 'remove', '--force', worktree]).catch(() => null);
    if (result?.code === 0) {
      if (recorded) await unlink(sparseRecord(worktree)).catch(absentPath);
      log.info('Removed worker worktree', {
        directory: worktree,
        reason: 'worker start rollback',
      });
    }
  };
  if (paths.length) {
    try {
      await applyWorkerExclusions(worktree, paths, null);
      recorded = true;
    } catch (error) {
      await release();
      return { ok: false, reason: 'not_delivered', detail: String(error) };
    }
  }
  return { ok: true, value: { cwd: worktree, release } };
}

type Cleanup = NonNullable<WorkArchived['worktree']>;
export const WORKTREE_UNSAVED = [
  'The worktree has uncommitted changes; kept.',
  'The worktree has unpushed commits or cannot be verified; kept.',
  'The clone has a stash or another worktree; kept.',
] as const;
export const WORKTREE_SUBMODULES = 'Submodule worktrees require manual verification; kept.';
export const WORKTREE_REFERENCED = 'An open session or card references the worktree; kept.';
export const WORKTREE_SESSION_PATH_UNVERIFIED =
  'An open session path could not be verified; the worktree was kept.';
export const WORKTREE_MARKED = 'Previously marked as kept unsaved work; kept.';
export const WORKTREE_OUTSIDE_ROOT = 'The worktree is outside its managed root; kept.';
const WORKTREE_EXCLUSIVITY_UNPROVEN = 'Exclusive ownership could not be established; kept.';
const WORKTREE_LOCKED = 'The worktree is locked; kept.';
type CleanupFacts = {
  dirty: boolean;
  pushed: boolean;
  submodules: boolean;
  otherCloneState: boolean;
  inUse: boolean;
  protectedReason?: string;
};
export async function workerWorktreeHasSubmodules(directory: string): Promise<boolean> {
  return gitOutputHasRecordPrefix(
    directory,
    ['-c', 'core.fsmonitor=false', 'ls-files', '--stage', '-z'],
    '160000 ',
    { timeoutMs: null }
  );
}

export function planOwnedWorktreeCleanup(
  facts: CleanupFacts
): { value: true } | { reason: string } {
  if (facts.protectedReason) return { reason: facts.protectedReason };
  if (facts.otherCloneState) return { reason: WORKTREE_UNSAVED[2] };
  if (facts.submodules) return { reason: WORKTREE_SUBMODULES };
  if (facts.dirty) return { reason: WORKTREE_UNSAVED[0] };
  if (!facts.pushed) return { reason: WORKTREE_UNSAVED[1] };
  if (facts.inUse) return { reason: WORKTREE_IN_USE };
  return { value: true };
}

export const WORKTREE_UNVERIFIED = 'Could not verify or remove the worktree; kept';
export const worktreeUnverified = (error: unknown) =>
  `${WORKTREE_UNVERIFIED}: ${error instanceof Error ? error.message : String(error)}`;
export const worktreeKeepMarker = (reason: string) =>
  (WORKTREE_UNSAVED as readonly string[]).includes(reason) ||
  reason === WORKTREE_TRACKED_SETTINGS ||
  reason === WORKTREE_SUBMODULES ||
  reason === WORKTREE_MARKED;
export const WORKER_FOLDER_DIRTY = 'worker_folder_dirty';
export const worktreeKeptUnsaved = (reason: string) =>
  worktreeKeepMarker(reason) ||
  reason.startsWith(WORKTREE_UNVERIFIED) ||
  reason.startsWith(`${WORKER_FOLDER_DIRTY}: `);

export const WORKTREE_IN_USE =
  'A running process is inside the worktree, or the process check failed; kept.';

type ProcReader = {
  readdir(path: string): Promise<string[]>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  readlink(path: string): Promise<string>;
};

export async function procFolderInUse(
  root: string,
  proc: ProcReader = { readdir, readFile, readlink },
  includeOpenFiles = false
): Promise<boolean> {
  const uid = process.getuid?.();
  const pids = (await proc.readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const busy = await Promise.all(
    pids.map(async (pid) => {
      try {
        const ids = /^Uid:\s+(.*)$/m.exec(await proc.readFile(`/proc/${pid}/status`, 'utf8'));
        if (!ids) return true;
        const [real, effective] = ids[1].split(/\s+/);
        if (real !== String(uid) && effective !== String(uid)) return false;
        const inside = (path: string) => `${path}/`.startsWith(`${root}/`);
        if (inside(await proc.readlink(`/proc/${pid}/cwd`))) return true;
        if (!includeOpenFiles) return false;
        const fd = `/proc/${pid}/fd`;
        return (
          await Promise.all(
            (
              await proc.readdir(fd)
            ).map(async (name) => {
              try {
                return inside(await proc.readlink(`${fd}/${name}`));
              } catch (error) {
                return !['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');
              }
            })
          )
        ).includes(true);
      } catch (error) {
        return !['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');
      }
    })
  );
  return busy.includes(true);
}

async function testRunProcesses(): Promise<string[]> {
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const parents = new Map<string, string>();
  await Promise.all(
    pids.map(async (pid) => {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
      if (stat) parents.set(pid, stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    })
  );
  const self = String(process.pid);
  return pids.filter((pid) => {
    for (let at = parents.get(pid), hops = 0; at && hops < 64; at = parents.get(at), hops++)
      if (at === self) return true;
    return false;
  });
}

export async function folderInUse(directory: string, includeOpenFiles = false): Promise<boolean> {
  const root = await realpath(directory);
  const inside = (path: string) => `${path}/`.startsWith(`${root}/`);
  if (process.platform === 'linux')
    return procFolderInUse(
      root,
      process.env.NODE_ENV === 'test' && process.env.HYPERNEO_TEST_OWN_PROCESSES === '1'
        ? { readdir: testRunProcesses, readFile, readlink }
        : undefined,
      includeOpenFiles
    );
  const uid = String(process.getuid?.() ?? '');
  const selection = includeOpenFiles ? ['+D', root] : ['-w', '-d', 'cwd'];
  try {
    const { stdout } = await execFileAsync('lsof', ['-a', ...selection, '-u', uid, '-Fn'], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10_000,
    });
    return stdout.split('\n').some((line) => line.startsWith('n') && inside(line.slice(1)));
  } catch (error) {
    const failure = error as { code?: number; stderr?: string; stdout?: string };
    if (includeOpenFiles && failure.code === 1 && !failure.stderr && !failure.stdout) return false;
    throw error;
  }
}

const definedEnvironment = (values: Record<string, string | undefined>) =>
  Object.fromEntries(
    Object.entries(values).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]]))
  ) as Record<string, string>;

export function cleanupGit(
  directory: string,
  extraEnv: Record<string, string> = {},
  signal?: AbortSignal
): GitReader {
  const environment = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(?:GIT_|(?:EDITOR|PAGER|PREFIX|SSH_ASKPASS|VISUAL)$)/i.test(key)
      )
    ),
    GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO,
    GIT_ALLOW_PROTOCOL: process.env.GIT_ALLOW_PROTOCOL,
    GIT_PROTOCOL_FROM_USER: process.env.GIT_PROTOCOL_FROM_USER,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    ...extraEnv,
  };
  return gitReader(directory, { env: definedEnvironment(environment), signal, timeoutMs: null });
}

function remoteVerificationGit(directory: string): GitReader {
  return cleanupGit(
    directory,
    { GIT_TERMINAL_PROMPT: '0' },
    AbortSignal.timeout(REMOTE_VERIFICATION_TIMEOUT_MS)
  );
}

export function linkedCleanupStatus(directory: string): Promise<string> {
  return readGit(
    directory,
    [
      '--no-optional-locks',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.filemode=true',
      '-c',
      'core.trustctime=true',
      '-c',
      'core.checkStat=default',
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--ignored=traditional',
      '--ignore-submodules=none',
    ],
    {
      env: definedEnvironment({
        ...process.env,
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
      }),
    }
  );
}

async function fetchCanonicalBranches(git: GitReader, source: string): Promise<void> {
  if (!isAbsolute(source)) throw new Error('The clone names no source checkout.');
  const url = (await readGit(source, ['remote', 'get-url', 'origin'])).trim();
  const checked = await git.raw(['for-each-ref', '--format=%(refname)', 'refs/hyperneo-check/']);
  for (const ref of checked.split('\n').filter(Boolean)) await git.raw(['update-ref', '-d', ref]);
  await git.raw([
    'fetch',
    '--quiet',
    '--prune',
    '--no-tags',
    '--',
    url,
    '+refs/heads/*:refs/hyperneo-check/*',
  ]);
}

const inside = (root: string, directory: string) => {
  const path = relative(root, directory);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

export type WorktreeArchiveLock = { file: string; identity: string; existing: boolean };

function absentPath(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
}

async function readWorktreeLock(file: string) {
  const stat = await lstat(file, { bigint: true }).catch(absentPath);
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error('The worktree lock is not a regular file.');
  const ours =
    stat.nlink === 1n &&
    stat.size === BigInt(CODEX_ARCHIVE_LOCK.length + 1) &&
    (await readFile(file, 'utf8')) === `${CODEX_ARCHIVE_LOCK}\n`;
  return { identity: `${stat.dev}:${stat.ino}`, ours };
}

export async function withCodexArchiveWorktree<T>(
  directory: string,
  worktreesDir: string,
  archive: (lock: WorktreeArchiveLock | undefined, retain: () => void) => Promise<T>
): Promise<T> {
  const archiveWithoutLock = () => archive(undefined, () => {});
  if (!isAbsolute(directory)) return archiveWithoutLock();
  const root = await realpath(worktreesDir).catch(absentPath);
  if (!root) return archiveWithoutLock();
  const cwd = await realpath(directory).catch(absentPath);
  if (!cwd || !inside(root, cwd)) return archiveWithoutLock();
  const git = cleanupGit(cwd, { LC_ALL: 'C' }, AbortSignal.timeout(10_000));
  const location = await git
    .raw([
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir',
    ])
    .catch((error: unknown) => {
      if (error instanceof Error && error.message.startsWith('fatal: not a git repository'))
        return null;
      throw error;
    });
  if (location === null) return archiveWithoutLock();
  const [checkout, own, common] = location.trimEnd().split('\n');
  if (!checkout || !own || !common)
    throw new Error('Could not locate the worktree Git directories.');
  if (own === common || !inside(root, checkout)) return archiveWithoutLock();
  const file = join(own, 'locked');
  const changeLock = (...args: string[]) =>
    cleanupGit(checkout, {}, AbortSignal.timeout(10_000)).raw([
      'worktree',
      ...args,
      '--',
      checkout,
    ]);
  const attempt = async () => {
    let lock = await readWorktreeLock(file);
    const existing = !!lock;
    let created = false;
    if (!lock) {
      const acquired = await changeLock('lock', '--reason', CODEX_ARCHIVE_LOCK).then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error })
      );
      lock = await readWorktreeLock(file);
      if (!lock)
        throw acquired.ok ? new Error('Could not verify the worktree lock.') : acquired.error;
      created = acquired.ok && lock.ours;
    }
    let retained = false;
    try {
      return await archive(
        lock.ours ? { file, identity: lock.identity, existing } : undefined,
        () => {
          retained = true;
        }
      );
    } finally {
      if (created && !retained) {
        const current = await readWorktreeLock(file);
        if (current?.ours && current.identity === lock.identity) await changeLock('unlock');
      }
    }
  };
  const previous = codexArchiveAttempts.get(file);
  const pending = previous ? previous.then(attempt, attempt) : attempt();
  codexArchiveAttempts.set(file, pending);
  try {
    return await pending;
  } finally {
    if (codexArchiveAttempts.get(file) === pending) codexArchiveAttempts.delete(file);
  }
}

async function remoteContainsCommits(
  git: GitReader,
  remote: string,
  commits: string[]
): Promise<boolean> {
  const refs = (
    await git.raw(['ls-remote', '--', remote, 'refs/heads/*', 'refs/tags/*', 'refs/pull/*/head'])
  )
    .trim()
    .split('\n')
    .map((line) => line.split('\t'));
  const advertised = new Set(refs.map(([oid]) => oid).filter(Boolean));
  if (!advertised.size) return false;

  const unchecked = commits.filter((commit) => !advertised.has(commit));
  if (!unchecked.length) return true;
  const commitIds = new Set((await git.raw(['rev-list', '--no-walk', ...unchecked])).split(/\s+/));
  if (unchecked.some((oid) => !commitIds.has(oid))) return false;

  const localRefs = await git.raw(['for-each-ref', '--format=%(objectname) %(*objectname)']);
  const known = [...new Set([...localRefs.split(/\s+/), ...commits])].filter((oid) =>
    advertised.has(oid)
  );
  const allReachable = async (tips: string[]) =>
    !(await git.raw(['rev-list', '--max-count=1', ...unchecked, '--not', ...tips])).trim();
  if (known.length && (await allReachable(known))) return true;

  const tips = [
    ...new Set(refs.flatMap(([oid, ref]) => (ref?.startsWith('refs/heads/') ? [oid] : []))),
  ];
  if (!tips.length) return false;
  await fetchVerificationTips(git, remote, tips);
  return allReachable([...new Set([...known, ...tips])]);
}

async function commitsArePushed(directory: string, ...commits: string[]): Promise<boolean> {
  const git = remoteVerificationGit(directory);
  const remotes = (await git.raw(['remote'])).trim().split('\n').filter(Boolean);
  if (!remotes.length) throw new Error('No Git remote is configured.');

  let failure: { error: unknown } | undefined;
  for (const remote of remotes) {
    try {
      if (await remoteContainsCommits(git, remote, commits)) return true;
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
  return false;
}

export async function prunePublishedWorkerHistory(project: string): Promise<boolean> {
  if (!isAbsolute(project)) return true;
  const git = remoteVerificationGit(project);
  const rows = await git.raw([
    'for-each-ref',
    '--format=%(refname)%09%(objectname)%09%(objecttype)%09%(symref)',
    KEPT_REF_PREFIX,
  ]);
  const pins = rows.split('\n').flatMap((line) => {
    const [ref, oid, type, symbolic] = line.split('\t');
    const match = ref.match(
      /^refs\/hyperneo\/kept\/(desktop-hn-[0-9a-f]{12}|[0-9a-f-]{36})\/([0-9a-f]{40})$/
    );
    const desktop = match?.[1].startsWith('desktop-');
    return match && !symbolic && match[2] === oid && (desktop || type === 'commit')
      ? [{ ref, oid, type, desktop }]
      : [];
  });
  let desktopPins = pins.filter(({ desktop }) => desktop).length;
  if (!pins.length) return false;
  if (
    process.env.GIT_GRAFT_FILE ||
    (await lstat(
      (await git.raw(['rev-parse', '--path-format=absolute', '--git-path', 'info/grafts'])).trim()
    ).catch(missingEntry))
  )
    return desktopPins > 0;
  const patterns = desktopPins ? ['refs/heads/*', 'refs/tags/*'] : ['refs/heads/*'];
  const refs = await git.raw(['ls-remote', '--refs', '--', 'origin', ...patterns]);
  const advertised = refs.split('\n').map((line) => line.split('\t'));
  const published = new Set(advertised.map(([oid]) => oid));
  const tips = [
    ...new Set(
      advertised.flatMap(([oid, ref]) =>
        ref?.startsWith('refs/heads/') && /^[0-9a-f]{40}$/.test(oid) ? [oid] : []
      )
    ),
  ];
  if (tips.length && pins.some(({ type }) => type === 'commit'))
    await fetchVerificationTips(git, 'origin', tips);
  for (const { ref, oid, type, desktop } of pins) {
    if (
      (desktop && published.has(oid)) ||
      (type === 'commit' &&
        tips.length &&
        !(await git.raw(['rev-list', '--max-count=1', oid, '--not', ...tips])).trim())
    ) {
      await git.raw(['update-ref', '--no-deref', '-d', ref, oid]);
      if (desktop) desktopPins--;
    }
  }
  return desktopPins > 0;
}

type DesktopCheckout = {
  checkout: string;
  recoverTracked?: boolean;
  recoverUntracked?: boolean;
  job?: string;
  recordHistory?: (repository: string) => Promise<void>;
};
export type WorktreeProtection = (
  directory: string,
  project?: string,
  recheckKept?: boolean,
  relocation?: { original: string; destination: string }
) => Promise<string | DesktopCheckout | undefined>;
type ExclusiveWorkspace = { folder: string; identity: string };
type CreatedWorkspace = { createdIdentity: string };
type CleanupOptions = {
  protection?: WorktreeProtection;
  exclusive?: ExclusiveWorkspace;
  createdIdentity?: string;
  allowUntrackedEmptySettings?: boolean;
  archiveLock?: WorktreeArchiveLock;
  confirmRetainedArchive?: () => Promise<boolean>;
};
type RetainedRemoval = {
  archiveLock: WorktreeArchiveLock;
  directory: string;
  sameDirectories(): Promise<boolean>;
  remove(): Promise<Cleanup>;
};
type VerifiedCleanupFacts = CleanupFacts & { remove?: () => Promise<Cleanup | RetainedRemoval> };

const kept = (directory: string, reason: string): Cleanup => ({
  directory,
  removed: false,
  reason,
});

async function removeVerifiedWorktree(outcome: Cleanup | RetainedRemoval): Promise<Cleanup> {
  if (!('archiveLock' in outcome)) return outcome;
  const { file, identity } = outcome.archiveLock;
  const lock = await readWorktreeLock(file);
  if (!lock?.ours || lock.identity !== identity || !(await outcome.sameDirectories()))
    return kept(outcome.directory, WORKTREE_LOCKED);
  await unlink(file);
  try {
    return await outcome.remove();
  } catch (error) {
    if (await outcome.sameDirectories()) {
      await writeFile(file, `${CODEX_ARCHIVE_LOCK}\n`, { flag: 'wx' }).catch((failure) => {
        if (failure.code !== 'EEXIST') throw failure;
      });
    }
    throw error;
  }
}

async function directoryIdentity(path: string) {
  const stat = await lstat(path, { bigint: true }).catch(missingEntry);
  if (stat?.isDirectory()) return `${stat.dev}:${stat.ino}`;
}

export async function exclusiveCheckoutIdentity(path: string, retry = false) {
  const stat = await lstat(path, { bigint: true }).catch(missingEntry);
  if (!stat?.isDirectory()) return null;
  return process.platform === 'darwin'
    ? workerFileIdentity(path, stat, retry)
    : `${stat.dev}:${stat.ino}`;
}

export async function createdCheckoutIdentity(directory: string, retry = false) {
  try {
    const canonical = await realpath(directory);
    const own = (await cleanupGit(canonical).raw(['rev-parse', '--absolute-git-dir'])).trim();
    const gitFile = join(canonical, '.git');
    const [root, pointer, admin] = await Promise.all(
      [directory, gitFile, own].map((path) => lstat(path, { bigint: true }))
    );
    if (root.isDirectory() && pointer.isFile() && admin.isDirectory()) {
      const entries = await Promise.all([
        workerFileIdentity(directory, root, retry),
        workerFileIdentity(gitFile, pointer, retry),
        workerFileIdentity(own, admin, retry),
      ]);
      if (entries.every(Boolean)) return JSON.stringify([canonical, own, ...entries]);
    }
  } catch (error) {
    log.warn('Could not verify worker checkout identity', error);
  }
}

export async function narrowIdleWorker(
  directory: string,
  project: string,
  branch: string,
  claim: ExclusiveWorkspace | undefined,
  paths: string[],
  whileIdle: (update: () => Promise<void>) => Promise<void>
) {
  const identity = await directoryIdentity(directory);
  if (!identity) return;
  const canonical = await realpath(directory);
  const branchRef = `refs/heads/${branch}`;
  if (
    (claim &&
      (claim.folder !== canonical ||
        claim.identity !== (await exclusiveCheckoutIdentity(directory)))) ||
    cleanupLeases.has(canonical)
  )
    return;
  cleanupLeases.add(canonical);
  try {
    if (
      !(await lstat(pendingSparseRecord(directory)).catch(absentPath)) &&
      (await skippedDirectories(directory)).join(',') === paths.join(',')
    )
      return;
    const git = cleanupGit(canonical);
    const own = (await git.raw(['rev-parse', '--absolute-git-dir'])).trim();
    const common = join(await realpath(project), '.git');
    const onWorkerBranch = async () =>
      (await git.raw(['symbolic-ref', '--quiet', '--no-recurse', 'HEAD'])).trim() === branchRef &&
      !(await lstat(join(common, branchRef + '.lock')).catch(absentPath));
    const inUse = async () =>
      (await Promise.all([folderInUse(canonical, true), folderInUse(own, true)])).some(Boolean);
    const clearToUpdate = async () =>
      !(await inUse()) &&
      (await onWorkerBranch()) &&
      !(await readdir(common)).some((name) => name.endsWith('.lock')) &&
      (await readExpandedWorktreeHistory(
        git,
        own,
        (await git.raw(['rev-parse', 'HEAD'])).trim(),
        true,
        false,
        false,
        directory
      ));
    if (
      dirname(own) !== join(common, 'worktrees') ||
      (await git.raw(['rev-parse', '--show-toplevel'])).trim() !== canonical ||
      !(await lstat(join(canonical, '.git'))).isFile() ||
      (await realpath(join(canonical, '.git'))) !== join(canonical, '.git') ||
      (await realpath(own)) !== own ||
      (await realpath((await readFile(join(own, 'gitdir'), 'utf8')).trim())) !==
        join(canonical, '.git') ||
      (await git.raw(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim() !==
        common ||
      (await workerWorktreeHasSubmodules(canonical)) ||
      !(await git.raw(['ls-files', '-z', '--', ...paths])) ||
      !(await clearToUpdate()) ||
      (await directoryIdentity(directory)) !== identity
    )
      return;
    const generated = await readGeneratedPaths(
      git,
      directory,
      await linkedCleanupStatus(canonical),
      true
    );
    if (
      !generated ||
      generated.some((file) =>
        paths.some((path) => file.toLowerCase().startsWith(path.toLowerCase()))
      )
    )
      return;
    if ((await workerExclusions(project)).join(',') !== paths.join(',')) return;
    await whileIdle(async () => {
      if (
        (await clearToUpdate()) &&
        (await directoryIdentity(directory)) === identity &&
        (await realpath(directory)) === canonical
      )
        await applyWorkerExclusions(directory, paths, canonical);
    });
  } catch (error) {
    log.warn('Kept idle worker worktree', error);
  } finally {
    cleanupLeases.delete(canonical);
  }
}

async function readExclusiveCleanup(
  directory: string,
  canonical: string,
  git: GitReader,
  common: string,
  own: string,
  claim: ExclusiveWorkspace | CreatedWorkspace | DesktopCheckout,
  protection: WorktreeProtection,
  project: string | undefined,
  { archiveLock, confirmRetainedArchive, allowUntrackedEmptySettings = false }: CleanupOptions,
  retryMarked: boolean
): Promise<{ value: VerifiedCleanupFacts } | { reason: Cleanup }> {
  if (
    ('folder' in claim && claim.identity === unverifiedWorkerIdentity) ||
    ('createdIdentity' in claim && claim.createdIdentity === unverifiedWorkerIdentity)
  )
    return { reason: kept(directory, 'Stable volume identity could not be recorded; kept.') };
  const exclusiveRoot = exclusiveWorkerRoot();
  const insideExclusiveRoot =
    !!(await directoryIdentity(exclusiveRoot)) &&
    dirname(canonical) === (await realpath(exclusiveRoot));
  const desktop = 'checkout' in claim;
  const created = 'createdIdentity' in claim;
  const verifyPublished = desktop || created;
  const identity = await directoryIdentity(directory);
  const adminParent = join(common, 'worktrees');
  const adminIdentity = await directoryIdentity(own);
  const checkoutLink = join(canonical, '.git');
  const adminLink = join(own, 'gitdir');
  const sameDirectories = async () =>
    (await directoryIdentity(directory)) === identity &&
    (await directoryIdentity(own)) === adminIdentity;
  const matchesIdentity = async () =>
    !!identity &&
    (await sameDirectories()) &&
    (await lstat(checkoutLink)).isFile() &&
    (await lstat(adminLink)).isFile() &&
    (await realpath((await readFile(adminLink, 'utf8')).trim())) === checkoutLink &&
    (!('folder' in claim) || (await exclusiveCheckoutIdentity(directory)) === claim.identity) &&
    (!created || (await createdCheckoutIdentity(directory)) === claim.createdIdentity);
  if (
    (desktop
      ? !isAbsolute(claim.checkout) || canonical !== (await realpath(claim.checkout))
      : 'folder' in claim && (canonical !== claim.folder || !insideExclusiveRoot)) ||
    dirname(own) !== adminParent ||
    !(await directoryIdentity(adminParent)) ||
    !adminIdentity ||
    !(await matchesIdentity())
  )
    return { reason: kept(directory, WORKTREE_EXCLUSIVITY_UNPROVEN) };
  const inUse = async () =>
    (await Promise.all([folderInUse(canonical, true), folderInUse(own, true)])).some(Boolean);
  const lockFile = join(own, 'locked');
  const matchesArchiveLock = (lock: NonNullable<Awaited<ReturnType<typeof readWorktreeLock>>>) =>
    lock.ours && archiveLock?.file === lockFile && archiveLock.identity === lock.identity;
  const initialLock = verifyPublished ? await readWorktreeLock(lockFile) : undefined;
  if (initialLock && !matchesArchiveLock(initialLock))
    return { reason: kept(directory, WORKTREE_LOCKED) };
  if (confirmRetainedArchive && !initialLock) return { reason: kept(directory, WORKTREE_LOCKED) };
  if (confirmRetainedArchive && (await lstat(join(common, 'info', 'grafts')).catch(absentPath)))
    return { reason: kept(directory, WORKTREE_UNSAVED[1]) };
  if (await inUse()) return { reason: kept(directory, WORKTREE_IN_USE) };
  if (await workerWorktreeHasSubmodules(canonical))
    return { reason: kept(directory, WORKTREE_SUBMODULES) };
  const head = (await git.raw(['rev-parse', 'HEAD'])).trim();
  const untrackedEmptySettings = retryMarked
    ? 'require'
    : allowUntrackedEmptySettings
      ? 'allow'
      : 'keep';
  const readSafeStatus = async (checkout = canonical, reader = git) => {
    const status = await linkedCleanupStatus(checkout);
    const recoveryPaths: string[] = [];
    const remaining = status.split('\0').filter((entry) => {
      if (
        !desktop ||
        !claim.recoverTracked ||
        !recoverableArchiveEntry(entry, claim.recoverUntracked)
      )
        return true;
      recoveryPaths.push(entry.slice(3));
      return false;
    });
    if (
      (confirmRetainedArchive && remaining.some((entry) => entry.startsWith('?? '))) ||
      (await readGeneratedPaths(
        reader,
        checkout,
        remaining.join('\0'),
        true,
        desktop ? claim.job : undefined,
        desktop && claim.recoverTracked,
        canonical,
        untrackedEmptySettings
      )) === null
    )
      return undefined;
    return { status, recoveryPaths };
  };
  const readHistory = (reader = git) =>
    readExpandedWorktreeHistory(
      reader,
      own,
      head,
      true,
      confirmRetainedArchive ? 'retained' : desktop || 'exclusive',
      !!initialLock,
      directory
    );
  const hasOnlyFiles = () => hasOnlyWorktreeFiles(canonical, true);
  const initialStatus = await readSafeStatus();
  if (!initialStatus || !(await hasOnlyFiles()))
    return { reason: kept(directory, retryMarked ? WORKTREE_MARKED : WORKTREE_UNSAVED[0]) };
  if (retryMarked) {
    const reason = await protection(directory, project, true);
    if (typeof reason === 'string') return { reason: kept(directory, reason) };
  }
  const history = await readHistory();
  if (!history) return { reason: kept(directory, WORKTREE_UNSAVED[0]) };
  if (history === WORKTREE_TRACKED_SETTINGS) return { reason: kept(directory, history) };
  const branchRef = `refs/heads/session/${basename(canonical)}`;
  const branch = verifyPublished
    ? undefined
    : await readWorkerBranchHistory(git, common, branchRef, canonical);
  for (const commit of branch?.commits ?? []) history.add(commit);
  const hasNewHistory = (commits: Set<string>) =>
    [...commits].some((commit) => !history.has(commit));
  const sameBranch = (current: typeof branch) =>
    !!current && current.tip === branch?.tip && !hasNewHistory(current.commits);
  const historyChange = async (reader = git) => {
    const current = await readHistory(reader);
    if (current === WORKTREE_TRACKED_SETTINGS) return current;
    return !current ||
      hasNewHistory(current) ||
      (branch && !sameBranch(await readWorkerBranchHistory(git, common, branchRef, canonical)))
      ? WORKTREE_UNSAVED[1]
      : undefined;
  };

  const hasUntrackedSettings = (status: string) =>
    allowUntrackedEmptySettings && status.split('\0').some(untrackedClaudeSettings);
  const untrackedSettings = hasUntrackedSettings(initialStatus.status);
  const requirePublished = verifyPublished || untrackedSettings;
  const commits = confirmRetainedArchive || created || untrackedSettings ? [...history] : [head];
  const published =
    !!confirmRetainedArchive ||
    (await commitsArePushed(canonical, ...commits).catch((error: unknown) => {
      if (requirePublished) throw error;
      return false;
    }));
  if (requirePublished && !published) return { reason: kept(directory, WORKTREE_UNSAVED[1]) };
  const historyType = desktop ? 'object' : 'commit';
  const pinOwner = desktop ? `desktop-${workerWorkKey(canonical)}` : basename(canonical);
  const pins =
    confirmRetainedArchive || created
      ? []
      : [...history].filter((oid) => !published || oid !== head || branch?.commits.has(oid));
  try {
    for (const oid of pins) {
      if ((await git.raw(['rev-parse', '--verify', `${oid}^{${historyType}}`])).trim() !== oid)
        return { reason: kept(directory, WORKTREE_UNSAVED[1]) };
      await git.raw(['update-ref', `${KEPT_REF_PREFIX}${pinOwner}/${oid}`, oid]);
    }
  } finally {
    if (desktop && pins.length) await claim.recordHistory?.(project ?? common);
  }
  return {
    value: {
      dirty: false,
      pushed: true,
      submodules: false,
      otherCloneState: false,
      inUse: false,
      remove: async () => {
        if (requirePublished && !(await commitsArePushed(canonical, ...commits)))
          return kept(directory, WORKTREE_UNSAVED[1]);
        if (await inUse()) return kept(directory, WORKTREE_IN_USE);
        const protectedReason = await protection(
          directory,
          project,
          retryMarked || !!confirmRetainedArchive
        );
        if (typeof protectedReason === 'string') return kept(directory, protectedReason);
        if (!(await hasOnlyFiles()) || (await git.raw(['rev-parse', 'HEAD'])).trim() !== head)
          return kept(directory, WORKTREE_UNSAVED[0]);
        const safe = await readSafeStatus();
        if (!safe || (!untrackedSettings && hasUntrackedSettings(safe.status)))
          return kept(directory, WORKTREE_UNSAVED[0]);
        const changedHistory = await historyChange();
        if (changedHistory) return kept(directory, changedHistory);
        if (confirmRetainedArchive && !(await confirmRetainedArchive()))
          return kept(directory, WORKTREE_REFERENCED);
        if (!(await matchesIdentity())) return kept(directory, WORKTREE_EXCLUSIVITY_UNPROVEN);
        const repoGit = gitReader(common, { timeoutMs: null });
        const recoverEdits = desktop && claim.recoverTracked;
        const relocate = recoverEdits && safe.status !== '';
        const recoveryRoot = join(getDataDir(), 'work', 'recovery');
        const remove = async (...flags: string[]): Promise<Cleanup> => {
          const recovery = safe.recoveryPaths.length
            ? await preserveTrackedWorktree(
                {
                  raw: (args) =>
                    cleanupGit(
                      canonical,
                      {},
                      AbortSignal.timeout(REMOTE_VERIFICATION_TIMEOUT_MS)
                    ).raw(args),
                },
                canonical,
                head,
                safe.recoveryPaths,
                recoveryRoot
              )
            : undefined;
          if (
            relocate &&
            ((await readSafeStatus())?.status !== safe.status ||
              (await git.raw(['rev-parse', 'HEAD'])).trim() !== head ||
              (await historyChange()) ||
              !(await matchesIdentity()) ||
              (await inUse()) ||
              (confirmRetainedArchive && !(await confirmRetainedArchive())) ||
              typeof (await protection(directory, project, !!confirmRetainedArchive)) === 'string')
          )
            throw new Error('The worktree changed during its last removal checks.');
          if (relocate) {
            if (recovery) {
              await repoGit.raw(['update-ref', `refs/hyperneo/recovery/${head}`, head]);
            }
            const retained = await relocateRecoveredWorktree(
              repoGit,
              canonical,
              recovery?.directory ?? recoveryRoot
            );
            if (recovery) {
              const moved = join(retained, 'worktree');
              const relocation = { original: canonical, destination: moved };
              const reader = cleanupGit(
                moved,
                {},
                AbortSignal.timeout(REMOTE_VERIFICATION_TIMEOUT_MS)
              );
              try {
                if (
                  !(await skippedDirectories(canonical)).length &&
                  (await directoryIdentity(moved)) === identity
                ) {
                  for (const oid of history) {
                    if (oid !== head)
                      await repoGit.raw(['update-ref', `refs/hyperneo/recovery/${oid}`, oid]);
                  }
                  if (
                    (await directoryIdentity(moved)) === identity &&
                    (!confirmRetainedArchive || (await confirmRetainedArchive())) &&
                    typeof (await protection(directory, project, true, relocation)) !== 'string' &&
                    !(await folderInUse(moved, true)) &&
                    !(await folderInUse(own, true)) &&
                    !(await historyChange(reader)) &&
                    (await hasOnlyWorktreeFiles(moved, true)) &&
                    (await readSafeStatus(moved, reader))?.status === safe.status &&
                    (!confirmRetainedArchive || (await confirmRetainedArchive())) &&
                    typeof (await protection(directory, project, true, relocation)) !== 'string' &&
                    (await recovery.matchesCheckout(reader, moved)) &&
                    (await directoryIdentity(moved)) === identity
                  ) {
                    await discardRelocatedWorktree(repoGit, retained);
                    return { directory, removed: true, recoveryDirectory: recovery.directory };
                  }
                }
              } catch (error) {
                log.warn('Kept isolated worker worktree', error);
              }
            } else {
              const checkout = join(retained, 'worktree');
              const movedGit = cleanupGit(checkout);
              try {
                if (
                  (await directoryIdentity(checkout)) === identity &&
                  !(await folderInUse(checkout, true)) &&
                  !(await folderInUse(own, true)) &&
                  (await movedGit.raw(['rev-parse', 'HEAD'])).trim() === head &&
                  !(await historyChange(movedGit)) &&
                  (await hasOnlyWorktreeFiles(checkout, true)) &&
                  (await readGeneratedPaths(
                    movedGit,
                    checkout,
                    await linkedCleanupStatus(checkout),
                    true,
                    desktop ? claim.job : undefined,
                    true,
                    canonical
                  )) !== null
                ) {
                  await discardRelocatedWorktree(repoGit, retained);
                  log.info('Removed generated-only worker worktree', { directory: canonical });
                  return { directory, removed: true };
                }
              } catch (error) {
                log.warn('Kept isolated worker worktree', error);
              }
            }
            log.info('Relocated worker worktree for recovery', { directory: canonical, retained });
            return { directory, removed: true, recoveryDirectory: recovery?.directory ?? retained };
          }
          await repoGit.raw(['worktree', 'remove', ...flags, '--', canonical]);
          log.info('Removed worker worktree', {
            directory: canonical,
            reason: desktop
              ? 'verified published Desktop worktree'
              : created
                ? 'verified published worker worktree'
                : 'verified released exclusive workspace',
          });
          if (branch) {
            try {
              if (sameBranch(await readWorkerBranchHistory(repoGit, common, branchRef)))
                await repoGit.raw(['update-ref', '--no-deref', '-d', branchRef, branch.tip]);
            } catch (error) {
              log.warn(`Kept worker branch ${branchRef}:`, error);
            }
          }
          return { directory, removed: true };
        };
        if ((confirmRetainedArchive || recoverEdits) && archiveLock)
          return { archiveLock, directory, sameDirectories, remove };
        const lock = verifyPublished ? await readWorktreeLock(lockFile) : undefined;
        if (lock?.identity !== initialLock?.identity || (lock && !matchesArchiveLock(lock)))
          return kept(directory, WORKTREE_LOCKED);
        return recoverEdits ? remove() : remove('--force', ...(lock ? ['--force'] : []));
      },
    },
  };
}

async function readCleanupFacts(
  directory: string,
  roots: readonly string[],
  options: CleanupOptions
) {
  const canonical = await realpath(directory);
  let allowed = false;
  for (const root of roots) {
    const stat = await lstat(root).catch(missingEntry);
    if (stat && !stat.isSymbolicLink() && inside(await realpath(root), canonical)) {
      allowed = true;
      break;
    }
  }
  if (!allowed) return { reason: kept(directory, WORKTREE_OUTSIDE_ROOT) };

  const git = cleanupGit(canonical);
  if ((await realpath((await git.raw(['rev-parse', '--show-toplevel'])).trim())) !== canonical)
    return { reason: kept(directory, WORKTREE_OUTSIDE_ROOT) };
  const common = (
    await git.raw(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  ).trim();
  const own = (await git.raw(['rev-parse', '--path-format=absolute', '--git-dir'])).trim();
  const clone = common === own;
  if (clone && !(await lstat(join(own, 'hyperneo-source-checkout')).catch(missingEntry)))
    return { reason: kept(directory, 'The folder is not a linked worker worktree; kept.') };
  const cloneSource = clone
    ? (await readFile(join(own, 'hyperneo-source-checkout'), 'utf8')).trim()
    : undefined;
  const project = cloneSource ?? (basename(common) === '.git' ? dirname(common) : undefined);
  const protectedReason = await options.protection?.(
    directory,
    project,
    !!options.confirmRetainedArchive
  );
  const retryMarked = protectedReason === WORKTREE_MARKED && !!options.allowUntrackedEmptySettings;
  const protectionRefused = typeof protectedReason === 'string';
  const claim =
    options.exclusive ??
    (options.createdIdentity
      ? { createdIdentity: options.createdIdentity }
      : protectionRefused
        ? undefined
        : protectedReason);
  if (claim && options.protection && !clone && (!protectionRefused || retryMarked))
    return readExclusiveCleanup(
      directory,
      canonical,
      git,
      common,
      own,
      claim,
      options.protection,
      project,
      options,
      retryMarked
    );
  if (protectionRefused) return { reason: kept(directory, protectedReason) };
  const head = (await git.raw(['rev-parse', 'HEAD'])).trim();
  const branch = (await git.raw(['branch', '--show-current'])).trim();
  if (cloneSource !== undefined)
    await fetchCanonicalBranches(remoteVerificationGit(canonical), cloneSource);
  const [status, pushed, submodules, stash, worktrees] = await Promise.all([
    clone
      ? git.raw(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])
      : linkedCleanupStatus(canonical).then(statusWithoutClaudeSettings),
    clone
      ? git
          .raw([
            'rev-list',
            '--count',
            'HEAD',
            '--branches',
            '--tags',
            '--not',
            '--glob=refs/hyperneo-check/*',
          ])
          .then((count) => count.trim() === '0')
      : commitsArePushed(canonical, head),
    workerWorktreeHasSubmodules(canonical),
    clone ? git.raw(['stash', 'list']) : '',
    clone ? git.raw(['worktree', 'list', '--porcelain']) : '',
  ]);
  const inUse = await folderInUse(canonical).catch(() => true);
  let generated = false;
  let squash = false;
  if (!clone && options.protection && !submodules && !inUse && (status || !pushed)) {
    const paths = await readGeneratedPaths(git, canonical, status);
    if (
      paths &&
      (status || branch) &&
      (await canRemoveExpandedWorktree(git, canonical, own, head))
    ) {
      generated = paths.length > 0;
      squash =
        !pushed &&
        !!branch &&
        (await headMatchesLandedSquash(remoteVerificationGit(canonical), canonical, head).catch(
          () => false
        ));
    }
  }
  return {
    value: {
      dirty: status.trim() !== '' && !generated,
      pushed: pushed || squash,
      submodules,
      inUse,
      otherCloneState: !!stash.trim() || (worktrees.match(/^worktree /gm)?.length ?? 0) > 1,
    },
  };
}

async function settleAbsentCheckout(
  directory: string
): Promise<{ value: string } | { reason: Cleanup }> {
  if (await lstat(directory).catch(missingEntry)) return { value: directory };
  await releaseRemovedWorkerFolders(directory);
  return { reason: { directory, removed: true } };
}

const runOwnedWorktreeCleanup = (superpipe({})('worker-worktree-cleanup') as PipelineAPI)
  .input(['directory', 'roots', 'options'])
  .pipe(settleAbsentCheckout, 'directory', 'result:outcome')
  .pipe(readCleanupFacts, ['outcome', 'roots', 'options'], 'result:outcome')
  .pipe(
    async (facts: VerifiedCleanupFacts, directory: string) => {
      const plan = planOwnedWorktreeCleanup(facts);
      if ('reason' in plan) return kept(directory, plan.reason);
      return facts.remove?.() ?? kept(directory, WORKTREE_EXCLUSIVITY_UNPROVEN);
    },
    ['outcome', 'directory'],
    'outcome'
  )
  .pipe(removeVerifiedWorktree, 'outcome', 'outcome')
  .pipe(
    async (outcome: Cleanup) => {
      if (outcome.removed) await releaseRemovedWorkerFolders(outcome.directory);
      return outcome;
    },
    'outcome',
    'outcome'
  )
  .endAsync('outcome') as (
  directory: string,
  roots: readonly string[],
  options: CleanupOptions
) => Promise<Cleanup>;

const cleanupLeases = new Set<string>();
export async function cleanupOwnedWorktree(
  directory: string,
  roots: readonly string[],
  options: CleanupOptions = {}
): Promise<Cleanup | undefined> {
  if (!isAbsolute(directory) || !roots.some((root) => inside(resolve(root), resolve(directory))))
    return undefined;
  let key: string;
  try {
    key = (await lstat(directory).catch(missingEntry))
      ? await realpath(directory)
      : resolve(directory);
  } catch (error) {
    return kept(directory, worktreeUnverified(error));
  }
  if (cleanupLeases.has(key)) return kept(directory, WORKTREE_IN_USE);
  cleanupLeases.add(key);
  try {
    return await runOwnedWorktreeCleanup(directory, roots, options);
  } catch (error) {
    return kept(directory, worktreeUnverified(error));
  } finally {
    cleanupLeases.delete(key);
  }
}
