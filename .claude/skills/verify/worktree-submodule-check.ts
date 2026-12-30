import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  cleanupOwnedWorktree,
  WORKTREE_SUBMODULES,
} from '../../../packages/daemon/src/lib/drivers/work-placement.ts';

assert.equal(process.env.NODE_ENV, 'test');
const run = process.argv.at(-1)!;
const source = join(run, 'source');
const origin = join(run, 'origin.git');
const workers = join(run, 'workers');
const clean = join(workers, 'clean');
const submodule = join(workers, 'submodule');
const large = join(workers, 'large');
const largeStaged = join(run, 'large-staged-output');
const largeModes = join(run, 'large-mode-output');
const shim = join(run, 'git-shim');
const invoked = join(run, 'recursive-submodule-command');
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const git = (cwd: string, ...args: string[]) =>
  execFileSync(realGit, args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Cleanup Fixture',
      GIT_AUTHOR_EMAIL: 'cleanup@example.invalid',
      GIT_COMMITTER_NAME: 'Cleanup Fixture',
      GIT_COMMITTER_EMAIL: 'cleanup@example.invalid',
    },
  });

for (const directory of [source, workers, shim]) mkdirSync(directory);
git(run, 'init', '--quiet', '--bare', origin);
git(source, 'init', '--quiet', '-b', 'verify');
writeFileSync(join(source, 'published.txt'), 'published\n');
git(source, 'add', '--', 'published.txt');
git(source, 'commit', '--quiet', '-m', 'Published fixture');
const base = git(source, 'rev-parse', 'HEAD').trim();
git(source, 'remote', 'add', 'origin', origin);
git(source, 'push', '--quiet', 'origin', 'verify');
git(source, 'worktree', 'add', '--quiet', '--detach', clean, base);
git(source, 'worktree', 'add', '--quiet', '--detach', large, base);
const oversized = 17 * 1024 * 1024;
const stagedEntry = `100644 ${base} 0\tordinary.txt\0`;
const modeEntry = '100644\0';
writeFileSync(largeStaged, stagedEntry.repeat(Math.ceil(oversized / stagedEntry.length)));
writeFileSync(largeModes, modeEntry.repeat(Math.ceil(oversized / modeEntry.length)));

writeFileSync(join(source, '.gitmodules'), '[submodule "example"]\n\tpath = example\n\turl = ./origin.git\n');
git(source, 'add', '--', '.gitmodules');
git(source, 'update-index', '--add', '--cacheinfo', `160000,${base},example`);
git(source, 'commit', '--quiet', '-m', 'Record a submodule');
git(source, 'push', '--quiet', 'origin', 'verify');
git(source, 'worktree', 'add', '--quiet', '--detach', submodule, 'HEAD');

writeFileSync(join(shim, 'git'), [
  '#!/bin/sh',
  'if [ "$1 $2 $3" = "submodule status --recursive" ]; then',
  '  touch "$VERIFY_RECURSIVE_SUBMODULE_MARKER"',
  '  exit 0',
  'fi',
  'if [ "$PWD" = "$VERIFY_LARGE_CHECKOUT" ] && [ "$3" = ls-files ]; then',
  '  case "$4" in',
  '    --stage) exec cat "$VERIFY_LARGE_STAGED" ;;',
  '    --format=*) exec cat "$VERIFY_LARGE_MODES" ;;',
  '  esac',
  'fi',
  'exec "$VERIFY_REAL_GIT" "$@"',
].join('\n') + '\n', { mode: 0o700 });
const originalPath = process.env.PATH;
process.env.PATH = `${shim}:${originalPath}`;
process.env.VERIFY_REAL_GIT = realGit;
process.env.VERIFY_RECURSIVE_SUBMODULE_MARKER = invoked;
process.env.VERIFY_LARGE_CHECKOUT = large;
process.env.VERIFY_LARGE_STAGED = largeStaged;
process.env.VERIFY_LARGE_MODES = largeModes;
try {
  const runCleanup = (checkout: string) =>
    cleanupOwnedWorktree(checkout, [workers], {
      protection: async () => ({ checkout, recoverTracked: true }),
    });
  const removed = await runCleanup(clean);
  assert(removed?.removed, JSON.stringify(removed));
  assert(!existsSync(clean));
  assert(!existsSync(invoked), 'Archive started a recursive submodule status command for a clean checkout.');
  const held = await runCleanup(submodule);
  assert.deepEqual(held, { directory: submodule, removed: false, reason: WORKTREE_SUBMODULES });
  assert(existsSync(submodule));
  assert(!existsSync(invoked));
  assert.match(git(submodule, 'ls-files', '--stage', '--', 'example'), /^160000 /);
  const reclaimedLarge = await runCleanup(large);
  assert(reclaimedLarge?.removed, JSON.stringify(reclaimedLarge));
  assert(!existsSync(large));
} finally {
  process.env.PATH = originalPath;
}
console.log('PASS: reclaimed two published checkouts, including a large index, and kept one with a Git submodule.');
