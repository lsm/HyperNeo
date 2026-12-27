import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  cleanupOwnedWorktree,
  prepareWorkerFolder,
  withCodexArchiveWorktree,
} from '../../../packages/daemon/src/lib/drivers/work-placement.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';
import {
  skippedDirectories,
  sparseRecord,
  workerWorkLocationsBrief,
} from '../../../packages/daemon/src/lib/work-locations.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const repo = join(run, 'project');
const origin = join(run, 'origin.git');
const worktreesDir = join(run, 'workers');
const marker = join(run, 'smudged');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd }).toString().trim();
git(run, 'init', '-q', '--bare', origin);
git(run, 'init', '-q', '-b', 'dev', repo);
git(repo, 'config', 'user.name', 'Proof');
git(repo, 'config', 'user.email', 'proof@example.com');
mkdirSync(join(repo, 'assets', 'large'), { recursive: true });
const file = 'assets/large/item';
writeFileSync(join(repo, file), 'original');
writeFileSync(join(repo, '.gitattributes'), file + ' filter=probe\n');
git(repo, 'add', '.gitattributes', file);
git(repo, 'commit', '-qm', 'published');
git(repo, 'remote', 'add', 'origin', origin);
git(repo, 'push', '-q', 'origin', 'dev');
git(repo, 'config', 'filter.probe.smudge', 'touch "$HOME/../smudged" && cat');
git(repo, 'config', 'hyperneo.workerExclude', 'assets/large/');
for (const expand of [false, true]) {
  const prepared = await prepareWorkerFolder(repo, {
    worktreesDir,
    newId: () => crypto.randomUUID(),
    gitCheckout: async () => ({ repo, linked: false }),
    spawn: spawnProcess,
  });
  assert.ok(prepared.ok, JSON.stringify(prepared));
  const { cwd } = prepared.value;
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(join(cwd, 'assets/large')), false);
  assert.equal(existsSync(join(cwd, '.gitattributes')), true);
  assert.match(
    workerWorkLocationsBrief(cwd, undefined, await skippedDirectories(cwd)),
    /git restore --ignore-skip-worktree-bits -- assets\/large\//
  );
  const archive = () =>
    withCodexArchiveWorktree(cwd, worktreesDir, async (archiveLock, retain) => {
      assert.ok(archiveLock);
      retain();
      return cleanupOwnedWorktree(cwd, [worktreesDir], {
        archiveLock,
        protection: async () => ({ checkout: cwd }),
        confirmRetainedArchive: async () => true,
      });
    });
  if (expand) {
    const record = sparseRecord(cwd);
    const recorded = readFileSync(record);
    unlinkSync(record);
    assert.equal((await archive())?.removed, false);
    writeFileSync(record, recorded);
    const info = join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'info');
    const config = join(info, '..', 'config.worktree');
    const original = readFileSync(config, 'utf8');
    writeFileSync(config, original + '[extra]\n  keep = true\n');
    assert.equal((await archive())?.removed, false);
    writeFileSync(config, original);
    const patterns = join(info, 'sparse-checkout');
    const saved = readFileSync(patterns, 'utf8');
    writeFileSync(patterns, saved + '!/extra/\n');
    assert.equal((await archive())?.removed, false);
    writeFileSync(patterns, saved);
    git(cwd, 'update-index', '--assume-unchanged', '.gitattributes');
    assert.equal((await archive())?.removed, false);
    git(cwd, 'update-index', '--no-assume-unchanged', '.gitattributes');
    const extra = join(info, 'notes');
    writeFileSync(extra, 'keep');
    assert.equal((await archive())?.removed, false);
    unlinkSync(extra);
    git(cwd, 'restore', '--ignore-skip-worktree-bits', '--', 'assets/large/');
    assert.ok(existsSync(marker));
    assert.equal(readFileSync(join(cwd, file), 'utf8'), 'original');
    writeFileSync(join(cwd, file), 'edited');
    assert.equal((await archive())?.removed, false);
    writeFileSync(join(cwd, file), 'original');
  }
  const receipt = await archive();
  console.log({ expand, receipt });
  assert.equal(receipt?.removed, true, JSON.stringify(receipt));
  assert.equal(existsSync(cwd), false);
  assert.equal(existsSync(sparseRecord(cwd)), false);
  assert.equal(readFileSync(join(repo, file), 'utf8'), 'original');
}
