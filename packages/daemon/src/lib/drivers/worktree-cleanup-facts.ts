import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SimpleGit } from 'simple-git';
import { z } from 'zod';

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

export async function fetchVerificationTips(git: SimpleGit, remote: string, tips: string[]) {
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

export function generatedWorktreePaths(status: string, hasTsProject: boolean): string[] | null {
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
      (parts.at(-1) !== '.DS_Store' && !(path === TS_BUILD_INFO && hasTsProject))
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

export async function readGeneratedPaths(git: SimpleGit, directory: string, status: string) {
  const paths = generatedWorktreePaths(status, true);
  if (!paths?.length) return paths;
  if (paths.includes(TS_BUILD_INFO)) {
    const files = await git.raw(['ls-tree', 'HEAD', '--', TS_CONFIG, TS_PACKAGE]);
    if (files.split('\n').filter((entry) => /^100(?:644|755) blob /.test(entry)).length !== 2)
      return null;
  }
  const device = lstatSync(directory).dev;
  for (const path of paths) {
    const parts = path.split('/');
    let absolute = directory;
    for (const [index, part] of parts.entries()) {
      absolute = join(absolute, part);
      const stat = lstatSync(absolute);
      if (
        stat.dev !== device ||
        (index === parts.length - 1
          ? !stat.isFile() || stat.nlink !== 1
          : !stat.isDirectory() || existsSync(join(absolute, '.git')))
      )
        return null;
    }
  }
  return paths;
}

export async function canRemoveExpandedWorktree(
  git: SimpleGit,
  directory: string,
  own: string,
  head: string
) {
  const files = ['HEAD', 'ORIG_HEAD', 'COMMIT_EDITMSG', 'commondir', 'gitdir', 'index'];
  if (
    readdirSync(own, { withFileTypes: true }).some((entry) =>
      files.includes(entry.name)
        ? !entry.isFile()
        : !['logs', 'refs'].includes(entry.name) || !entry.isDirectory()
    )
  )
    return false;
  const editMessage = join(own, 'COMMIT_EDITMSG');
  if (existsSync(editMessage)) {
    const commit = await git.raw(['cat-file', 'commit', head]);
    const messageAt = commit.indexOf('\n\n');
    if (
      messageAt < 0 ||
      !readFileSync(editMessage).equals(Buffer.from(commit.slice(messageAt + 2)))
    )
      return false;
  }
  const refs = join(own, 'refs');
  if (
    existsSync(refs) &&
    readdirSync(refs, { recursive: true, withFileTypes: true }).some(
      (entry) => !entry.isDirectory()
    )
  )
    return false;
  const logs = join(own, 'logs');
  if (
    existsSync(logs) &&
    readdirSync(logs, { withFileTypes: true }).some(
      (entry) => entry.name !== 'HEAD' || !entry.isFile()
    )
  )
    return false;
  const device = lstatSync(directory).dev;
  for (const pending = [directory]; pending.length; ) {
    const parent = pending.pop()!;
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      const path = join(parent, entry.name);
      if (entry.name.toLowerCase() === '.git' && parent !== directory) return false;
      if (entry.isDirectory()) {
        if (lstatSync(path).dev !== device) return false;
        pending.push(path);
      } else if (!entry.isFile() && !entry.isSymbolicLink()) return false;
    }
  }
  const paths = await git.raw(['ls-files', '-v', '-z']);
  if (paths.split('\0').some((entry) => entry && !entry.startsWith('H '))) return false;
  const reflog = join(own, 'logs', 'HEAD');
  const original = join(own, 'ORIG_HEAD');
  const history = new Set([head]);
  if (existsSync(reflog))
    for (const entry of readFileSync(reflog, 'utf8').trimEnd().split('\n')) {
      const [before, after] = entry.split(' ');
      if (!oid.safeParse(before).success || !oid.safeParse(after).success) return false;
      if (before !== '0'.repeat(40)) history.add(before);
      history.add(after);
    }
  if (existsSync(original)) {
    const commit = readFileSync(original, 'utf8').trim();
    if (!oid.safeParse(commit).success) return false;
    history.add(commit);
  }
  return !(
    await git.raw(['rev-list', '--max-count=1', ...history, '--not', '--branches', '--tags'])
  ).trim();
}

export async function headMatchesLandedSquash(git: SimpleGit, directory: string, head: string) {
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
