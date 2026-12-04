import { execFile } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readdir, readFile, readlink, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { type SimpleGit, simpleGit } from 'simple-git';
import superpipe, { type PipelineAPI } from 'superpipe';
import { Logger } from '../logger.ts';
import type { SpawnFn } from '../runtime-spawn/index.ts';
import type { Result, WorkArchived } from './types.ts';
import { releaseWorkerWorkFolders } from './worker-sandbox.ts';
import {
  canRemoveExpandedWorktree,
  fetchVerificationTips,
  headMatchesLandedSquash,
  readGeneratedPaths,
} from './worktree-cleanup-facts.ts';

const log = new Logger('work-placement');
const execFileAsync = promisify(execFile);
const REMOTE_VERIFICATION_TIMEOUT_MS = 10_000;

export async function releaseRemovedWorkerFolders(directory: string) {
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
  const added = await run(['worktree', 'add', '--detach', worktree, 'HEAD']);
  if (added.code !== 0) {
    const head = await run(['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (head.code === 1) return { ok: true, value: { cwd: folder, release: async () => {} } };
    return {
      ok: false,
      reason: 'not_delivered',
      detail: `Could not create a worktree in ${placement.repo}: ${added.stderr}`,
    };
  }
  return {
    ok: true,
    value: {
      cwd: worktree,
      release: async () => {
        await run(['worktree', 'remove', '--force', worktree]).catch(() => {});
      },
    },
  };
}

type Cleanup = NonNullable<WorkArchived['worktree']>;
export const WORKTREE_UNSAVED = [
  'The worktree has uncommitted changes; kept.',
  'The worktree has unpushed commits or cannot be verified; kept.',
  'The clone has a stash or another worktree; kept.',
] as const;
export const WORKTREE_SUBMODULES = 'Submodule worktrees require manual verification; kept.';
export const WORKTREE_REFERENCED = 'An open session or card references the worktree; kept.';
export const WORKTREE_MARKED = 'Previously marked as kept unsaved work; kept.';
const WORKTREE_OUTSIDE_ROOT = 'The worktree is outside its managed root; kept.';
const WORKTREE_CHANGED = 'The checkout changed while it was checked; kept.';
type CleanupFacts = {
  dirty: boolean;
  pushed: boolean;
  submodules: boolean;
  otherCloneState: boolean;
  inUse: boolean;
  protectedReason?: string;
};
export async function workerWorktreeHasSubmodules(directory: string): Promise<boolean> {
  return (await simpleGit(directory).raw(['submodule', 'status', '--recursive'])).trim() !== '';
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
  reason === WORKTREE_SUBMODULES ||
  reason === WORKTREE_MARKED;
export const worktreeKeptUnsaved = (reason: string) =>
  worktreeKeepMarker(reason) || reason.startsWith(WORKTREE_UNVERIFIED);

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
  const root = realpathSync(directory);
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

function remoteVerificationGit(directory: string): SimpleGit {
  return simpleGit({
    baseDir: directory,
    abort: AbortSignal.timeout(REMOTE_VERIFICATION_TIMEOUT_MS),
  }).env({
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
  });
}

function linkedCleanupStatus(directory: string) {
  return execFileAsync(
    'git',
    [
      '--no-optional-locks',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.filemode=true',
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--ignored=traditional',
      '--ignore-submodules=none',
    ],
    {
      cwd: directory,
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
    }
  ).then(({ stdout }) => stdout);
}

async function fetchCanonicalBranches(git: SimpleGit, source: string): Promise<void> {
  if (!isAbsolute(source)) throw new Error('The clone names no source checkout.');
  const url = (await simpleGit(source).raw(['remote', 'get-url', 'origin'])).trim();
  const checked = await git.raw(['for-each-ref', '--format=%(refname)', 'refs/hyperneo-check/']);
  for (const ref of checked.split('\n').filter(Boolean)) await git.raw(['update-ref', '-d', ref]);
  await git.raw([
    'fetch',
    '--quiet',
    '--prune',
    '--no-tags',
    url,
    '+refs/heads/*:refs/hyperneo-check/*',
  ]);
}

async function cloneState(git: SimpleGit): Promise<string> {
  return JSON.stringify(
    await Promise.all([
      git.raw(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']),
      git.raw(['stash', 'list']),
      git.raw(['worktree', 'list', '--porcelain']),
      git.raw(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags']),
      git.raw(['rev-parse', 'HEAD']),
    ])
  );
}

const inside = (root: string, directory: string) => {
  const path = relative(root, directory);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

async function remoteContainsHead(git: SimpleGit, remote: string, head: string): Promise<boolean> {
  const refs = (
    await git.raw(['ls-remote', '--', remote, 'refs/heads/*', 'refs/tags/*', 'refs/pull/*/head'])
  )
    .trim()
    .split('\n')
    .map((line) => line.split('\t'));
  const advertised = new Set(refs.map(([oid]) => oid).filter(Boolean));
  if (advertised.has(head)) return true;
  if (!advertised.size) return false;

  const contained = await git.raw([
    'for-each-ref',
    '--contains',
    head,
    '--format=%(objectname) %(*objectname)',
  ]);
  if (contained.split(/\s+/).some((oid) => advertised.has(oid))) return true;

  const tips = [
    ...new Set(refs.flatMap(([oid, ref]) => (ref?.startsWith('refs/heads/') ? [oid] : []))),
  ];
  if (!tips.length) return false;
  await fetchVerificationTips(git, remote, tips);
  return (await git.raw(['rev-list', '--count', head, '--not', ...tips])).trim() === '0';
}

async function headIsPushed(directory: string, head: string): Promise<boolean> {
  const git = remoteVerificationGit(directory);
  const remotes = (await git.raw(['remote'])).trim().split('\n').filter(Boolean);
  if (!remotes.length) throw new Error('No Git remote is configured.');

  let failure: { error: unknown } | undefined;
  for (const remote of remotes) {
    try {
      if (await remoteContainsHead(git, remote, head)) return true;
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
  return false;
}

export type WorktreeProtection = (
  directory: string,
  project?: string
) => Promise<string | undefined>;
type CleanupOptions = { protection?: WorktreeProtection; branch?: string };

const kept = (directory: string, reason: string): Cleanup => ({
  directory,
  removed: false,
  reason,
});

async function readCleanupFacts(
  directory: string,
  roots: readonly string[],
  options: CleanupOptions
) {
  if (!lstatSync(directory, { throwIfNoEntry: false }))
    return { reason: await finishCleanup(directory) };
  const canonical = realpathSync(directory);
  if (
    !roots.some(
      (root) =>
        existsSync(root) &&
        !lstatSync(root).isSymbolicLink() &&
        inside(realpathSync(root), canonical)
    )
  )
    return { reason: kept(directory, WORKTREE_OUTSIDE_ROOT) };

  const git = simpleGit(canonical).env({
    ...process.env,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
  });
  if (realpathSync((await git.revparse(['--show-toplevel'])).trim()) !== canonical)
    return { reason: kept(directory, WORKTREE_OUTSIDE_ROOT) };
  const common = (await git.revparse(['--path-format=absolute', '--git-common-dir'])).trim();
  const own = (await git.revparse(['--path-format=absolute', '--git-dir'])).trim();
  const clone = common === own;
  if (clone && !existsSync(join(own, 'hyperneo-source-checkout')))
    return { reason: kept(directory, 'The folder is not a linked worker worktree; kept.') };
  const cloneSource = clone
    ? (await readFile(join(own, 'hyperneo-source-checkout'), 'utf8')).trim()
    : undefined;
  const project = cloneSource ?? (basename(common) === '.git' ? dirname(common) : undefined);
  const protectedReason = await options.protection?.(directory, project);
  if (protectedReason) return { reason: kept(directory, protectedReason) };
  const head = (await git.revparse(['HEAD'])).trim();
  const branch = (await git.raw(['branch', '--show-current'])).trim();
  if (cloneSource !== undefined)
    await fetchCanonicalBranches(remoteVerificationGit(canonical), cloneSource);
  const state = clone ? await cloneState(git) : '';
  const [status, pushed, submodules, stash, worktrees] = await Promise.all([
    clone
      ? git.raw(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])
      : linkedCleanupStatus(canonical),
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
      : headIsPushed(canonical, head),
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
      git,
      clone,
      project,
      common,
      canonical,
      head,
      branch,
      state,
      status,
      generated,
      squash,
      facts: {
        dirty: status.trim() !== '' && !generated,
        pushed: pushed || squash,
        submodules,
        inUse,
        otherCloneState: !!stash.trim() || (worktrees.match(/^worktree /gm)?.length ?? 0) > 1,
      },
    },
  };
}

async function dropPublishedSessionBranch(
  git: SimpleGit,
  common: string,
  branch: string,
  head: string
) {
  const ref = `refs/heads/${branch}`;
  const args = ['--git-dir', common];
  const worktrees = await git.raw([...args, 'worktree', 'list', '--porcelain', '-z']);
  if (worktrees.split('\0').includes(`branch ${ref}`)) return;
  await git.raw([...args, 'update-ref', '--no-deref', '-d', ref, head]);
}

async function finishCleanup(directory: string): Promise<Cleanup> {
  await releaseRemovedWorkerFolders(directory);
  return { directory, removed: true };
}

type CheckedWorktree = NonNullable<Awaited<ReturnType<typeof readCleanupFacts>>['value']>;
async function removeCheckedWorktree(
  directory: string,
  checked: CheckedWorktree,
  roots: readonly string[],
  options: CleanupOptions
): Promise<Cleanup> {
  const { protection, branch } = options;
  const expanded = checked.generated || checked.squash;
  if (expanded) {
    const fresh = await readCleanupFacts(directory, roots, options);
    if (fresh.reason) return fresh.reason;
    const plan = planOwnedWorktreeCleanup(fresh.value.facts);
    if ('reason' in plan) return kept(directory, plan.reason);
    if (
      checked.head !== fresh.value.head ||
      checked.status !== fresh.value.status ||
      checked.branch !== fresh.value.branch ||
      checked.common !== fresh.value.common ||
      checked.canonical !== fresh.value.canonical ||
      checked.generated !== fresh.value.generated ||
      checked.squash !== fresh.value.squash
    )
      return kept(directory, WORKTREE_CHANGED);
  }
  const reason = await protection?.(directory, checked.project);
  if (reason) return kept(directory, reason);
  const { canonical, git, clone, state, common, head } = checked;
  if (realpathSync(directory) !== canonical) return kept(directory, WORKTREE_CHANGED);
  if (await folderInUse(canonical, expanded).catch(() => true))
    return kept(directory, WORKTREE_IN_USE);
  if (clone) {
    if ((await cloneState(git)) !== state) return kept(directory, WORKTREE_CHANGED);
    await rm(canonical, { recursive: true, force: true });
  } else {
    if (
      (await git.revparse(['HEAD'])).trim() !== head ||
      (await linkedCleanupStatus(canonical)) !== checked.status
    )
      return kept(directory, WORKTREE_CHANGED);
    const worktreeGit = simpleGit(dirname(canonical));
    const args = ['--git-dir', common, 'worktree'];
    const unlocked =
      !expanded &&
      (await worktreeGit.raw([...args, 'unlock', canonical]).then(
        () => true,
        () => false
      ));
    try {
      await worktreeGit.raw([
        ...args,
        'remove',
        ...(checked.generated ? ['--force'] : []),
        canonical,
      ]);
    } catch (error) {
      if (unlocked) await worktreeGit.raw([...args, 'lock', canonical]).catch(() => {});
      throw error;
    }
    if (!expanded && branch && branch === checked.branch && branch.startsWith('session/'))
      await dropPublishedSessionBranch(worktreeGit, common, branch, head).catch((error) =>
        log.warn('Could not drop the published session branch:', error)
      );
  }
  return finishCleanup(directory);
}

const runOwnedWorktreeCleanup = (superpipe({})('worker-worktree-cleanup') as PipelineAPI)
  .input(['directory', 'roots', 'options'])
  .pipe(readCleanupFacts, ['directory', 'roots', 'options'], 'result:outcome')
  .pipe(
    (checked: CheckedWorktree, directory: string) => {
      const plan = planOwnedWorktreeCleanup(checked.facts);
      return 'reason' in plan ? { reason: kept(directory, plan.reason) } : { value: checked };
    },
    ['outcome', 'directory'],
    'result:outcome'
  )
  .pipe(removeCheckedWorktree, ['directory', 'outcome', 'roots', 'options'], 'outcome')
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
    key = lstatSync(directory, { throwIfNoEntry: false })
      ? realpathSync(directory)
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
