import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { workerWorkEnvironment } from '../../../packages/daemon/src/lib/work-locations.ts';
import { readWorkerFolder } from '../../../packages/daemon/src/lib/drivers/worker-folder-status.ts';
import { cleanupOwnedWorktree, withCodexArchiveWorktree } from '../../../packages/daemon/src/lib/drivers/work-placement.ts';
import { preserveTrackedWorktree, recoverableArchiveEntry } from '../../../packages/daemon/src/lib/drivers/worktree-recovery.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
const source = join(run, 'source');
const restore = join(run, 'restore');
const recovery = join(run, 'recovery');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Recovery Fixture',
      GIT_AUTHOR_EMAIL: 'recovery@example.invalid',
      GIT_COMMITTER_NAME: 'Recovery Fixture',
      GIT_COMMITTER_EMAIL: 'recovery@example.invalid',
    },
  });

async function verifyCompaction() {
  const folder = join(run, 'compaction');
  const source = join(folder, 'source');
  const workers = join(folder, 'workers');
  const origin = join(folder, 'origin.git');
  const compact = join(workers, 'tracked');
  await mkdir(source, { recursive: true });
  await mkdir(workers);
  git(folder, 'init', '--quiet', '--bare', origin);
  git(source, 'init', '--quiet');
  await writeFile(join(source, 'notes.txt'), 'base\n');
  git(source, 'add', '--', 'notes.txt');
  git(source, 'commit', '--quiet', '-m', 'Tracked recovery fixture');
  const releaseBase = git(source, 'rev-parse', 'HEAD').trim();
  git(source, 'remote', 'add', 'origin', origin);
  git(source, 'push', '--quiet', 'origin', 'HEAD:refs/heads/verify');
  git(source, 'worktree', 'add', '--quiet', '--detach', compact, releaseBase);
  await writeFile(join(compact, 'notes.txt'), 'compact staged\n');
  git(compact, 'add', 'notes.txt');
  await writeFile(join(compact, 'notes.txt'), 'compact working\n');
  await chmod(join(compact, 'notes.txt'), 0o755);
  const compacted = await cleanupOwnedWorktree(compact, [workers], {
    protection: async () => ({ checkout: compact, recoverTracked: true }),
  });
  assert(compacted?.removed && compacted.recoveryDirectory, JSON.stringify(compacted));
  await assert.rejects(lstat(compact), { code: 'ENOENT' });
  const recoveryEntries = await readdir(compacted.recoveryDirectory);
  assert(!recoveryEntries.some((entry) => entry.startsWith('checkout-')), 'The archived checkout still occupies its relocated directory.');
  const compactRestore = join(folder, 'restored');
  git(source, 'worktree', 'add', '--quiet', '--detach', compactRestore, releaseBase);
  git(compactRestore, 'apply', '--index', join(compacted.recoveryDirectory, 'staged.patch'));
  assert.equal(git(compactRestore, 'show', ':notes.txt'), 'compact staged\n');
  const restoredFile = join(compactRestore, 'notes.txt');
  await copyFile(join(compacted.recoveryDirectory, 'working-0'), restoredFile);
  const snapshot = JSON.parse(await readFile(join(compacted.recoveryDirectory, 'receipt.json'), 'utf8'));
  await chmod(restoredFile, snapshot.files[0].mode);
  assert.equal(await readFile(restoredFile, 'utf8'), 'compact working\n');
  assert.equal((await lstat(restoredFile)).mode & 0o777, 0o755);
  const shared = join(workers, 'claimed-after-move');
  git(source, 'worktree', 'add', '--quiet', '--detach', shared, releaseBase);
  await writeFile(join(shared, 'notes.txt'), 'claimed worktree\n');
  let relocationVetoes = 0;
  const kept = await cleanupOwnedWorktree(shared, [workers], {
    protection: async (_directory, _project, _recheck, moved) => {
      if (!moved) return { checkout: shared, recoverTracked: true };
      relocationVetoes++;
      return 'Another work session owns the relocated checkout.';
    },
  });
  assert(kept?.removed && kept.recoveryDirectory, JSON.stringify(kept));
  assert.equal(relocationVetoes, 1);
  const relocated = (await readdir(kept.recoveryDirectory)).find((entry) => entry.startsWith('checkout-'));
  assert(relocated);
  assert.equal(await readFile(join(kept.recoveryDirectory, relocated, 'worktree', 'notes.txt'), 'utf8'),
    'claimed worktree\n');
  const raced = join(workers, 'edited-after-protection');
  git(source, 'worktree', 'add', '--quiet', '--detach', raced, releaseBase);
  await writeFile(join(raced, 'notes.txt'), 'snapshot version\n');
  const changed = await cleanupOwnedWorktree(raced, [workers], {
    protection: async (_directory, _project, _recheck, moved) => {
      if (moved) await writeFile(join(moved.destination, 'notes.txt'), 'version written during final protection check\n');
      return { checkout: raced, recoverTracked: true };
    },
  });
  assert(changed?.removed && changed.recoveryDirectory, JSON.stringify(changed));
  const changedContainer = (await readdir(changed.recoveryDirectory)).find((entry) => entry.startsWith('checkout-'));
  assert(changedContainer, 'Removal discarded an edit made during the final protection check.');
  assert.equal(
    await readFile(join(changed.recoveryDirectory, changedContainer, 'worktree', 'notes.txt'), 'utf8'),
    'version written during final protection check\n'
  );
  const openedLate = join(workers, 'opened-during-protection');
  git(source, 'worktree', 'add', '--quiet', '--detach', openedLate, releaseBase);
  await writeFile(join(openedLate, 'notes.txt'), 'still in use\n');
  let holder: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const result = await cleanupOwnedWorktree(openedLate, [workers], {
      protection: async (_directory, _project, _recheck, moved) => {
        if (moved) {
          holder = Bun.spawn([
            process.execPath,
            '-e',
            `const fd = require('node:fs').openSync(process.argv.at(-1), 'r+');
             process.stdout.write('ready');
             process.stdin.resume();
             process.stdin.on('end', () => require('node:fs').closeSync(fd));`,
            join(moved.destination, 'notes.txt'),
          ], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
          const stream = holder.stdout;
          assert(stream instanceof ReadableStream);
          const reader = stream.getReader();
          try {
            const first = await reader.read();
            assert.equal(Buffer.from(first.value ?? []).toString(), 'ready');
          } finally {
            reader.releaseLock();
          }
        }
        return { checkout: openedLate, recoverTracked: true };
      },
    });
    assert(holder, 'The fixture did not open a live descriptor after relocation.');
    assert(result?.removed && result.recoveryDirectory, JSON.stringify(result));
    const container = (await readdir(result.recoveryDirectory)).find((entry) => entry.startsWith('checkout-'));
    assert(container, 'Removal discarded a file still open after the final ownership check.');
    assert.equal(await readFile(join(result.recoveryDirectory, container, 'worktree', 'notes.txt'), 'utf8'), 'still in use\n');
  } finally {
    holder?.kill('SIGKILL');
    await holder?.exited;
  }
  console.log('PASS: the relocated checkout was kept when a process opened it during final protection.');
  if (process.platform === 'darwin') {
    const referencedLate = join(workers, 'referenced-during-open-file-scan');
    const addedReference = join(folder, 'reference-added');
    const lsof = execFileSync('which', ['lsof'], { encoding: 'utf8' }).trim();
    const shim = join(folder, 'open-file-scan');
    await mkdir(shim);
    await writeFile(join(shim, 'lsof'), [
      '#!/bin/sh',
      'case "${3-}" in',
      '  */recovery/worktree-*/checkout-*/worktree) : > "$VERIFY_LATE_REFERENCE" ;;',
      'esac',
      'exec "$VERIFY_REAL_LSOF" "$@"',
    ].join('\n') + '\n', { mode: 0o700 });
    git(source, 'worktree', 'add', '--quiet', '--detach', referencedLate, releaseBase);
    await writeFile(join(referencedLate, 'notes.txt'), 'retained work\n');
    const previousPath = process.env.PATH;
    process.env.PATH = `${shim}:${previousPath}`;
    process.env.VERIFY_LATE_REFERENCE = addedReference;
    process.env.VERIFY_REAL_LSOF = lsof;
    try {
      const result = await cleanupOwnedWorktree(referencedLate, [workers], {
        protection: async (_directory, _project, _recheck, moved) => {
          if (moved && (await lstat(addedReference).catch(() => null)))
            return 'A session now references the relocated checkout.';
          return { checkout: referencedLate, recoverTracked: true };
        },
      });
      assert((await lstat(addedReference)).isFile(), 'The moved checkout was not scanned.');
      assert(result?.removed && result.recoveryDirectory, JSON.stringify(result));
      const container = (await readdir(result.recoveryDirectory))
        .find((entry) => entry.startsWith('checkout-'));
      assert(container, 'A late session reference did not protect the relocated checkout.');
      assert.equal(
        await readFile(join(result.recoveryDirectory, container, 'worktree', 'notes.txt'), 'utf8'),
        'retained work\n'
      );
    } finally {
      process.env.PATH = previousPath;
      delete process.env.VERIFY_LATE_REFERENCE;
      delete process.env.VERIFY_REAL_LSOF;
    }
    console.log('PASS: a session reference created during the open-file scan kept the relocated checkout.');
  }
  console.log('PASS: reclaimed one relocated checkout, restored its edits, and kept late ownership and file changes.');
}

const previousRecoveryData = process.env.HYPERNEO_DATA_DIR!;
process.env.HYPERNEO_DATA_DIR = join(run, 'compaction-data');
await verifyCompaction().finally(() => {
  process.env.HYPERNEO_DATA_DIR = previousRecoveryData;
});

await mkdir(source);
git(source, 'init', '-q');
await writeFile(join(source, 'data.bin'), Buffer.from([0, 255, 42]));
await writeFile(join(source, 'removed.txt'), 'present\n');
await writeFile(join(source, 'notes.txt'), 'base\n');
git(source, 'add', '-A');
git(source, 'commit', '-qm', 'Fixture');
const base = git(source, 'rev-parse', 'HEAD').trim();
await writeFile(join(source, 'notes.txt'), 'staged\n');
git(source, 'add', 'notes.txt');
await writeFile(join(source, 'notes.txt'), 'working\r\n');
await writeFile(join(source, 'data.bin'), Buffer.from([0, 254, 255, 0, 42]));
await unlink(join(source, 'removed.txt'));
const paths = ['notes.txt', 'data.bin', 'removed.txt'];
const status = git(source, 'status', '--porcelain=v1', '-z');
assert.deepEqual(status.split('\0').filter(Boolean).filter((entry) => recoverableArchiveEntry(entry)), [
  ' M data.bin', 'MM notes.txt', ' D removed.txt',
]);
for (const entry of ['AA conflict', ' D .claude/settings.local.json', ' M .env', '?? draft'])
  assert(!recoverableArchiveEntry(entry));
const reader = { raw: async (args: string[]) => git(source, ...args) };
const saved = (await preserveTrackedWorktree(reader, source, base, paths, recovery)).directory;
assert.equal((await preserveTrackedWorktree(reader, source, base, paths, recovery)).directory, saved);
const receipt = JSON.parse(await readFile(join(saved, 'receipt.json'), 'utf8')) as {
  base: string;
  index: { file: string };
  files: { path: string; file: string | null; mode: number | null }[];
};
assert.equal(receipt.base, base);
assert.equal(receipt.files.length, 3);
assert.equal(git(source, 'status', '--porcelain=v1', '-z'), status);
assert.equal((await lstat(saved)).mode & 0o077, 0);

git(source, 'worktree', 'add', '--quiet', '--detach', restore, receipt.base);
git(restore, 'apply', '--index', join(saved, receipt.index.file));
for (const row of receipt.files) {
  if (row.file === null) {
    await unlink(join(restore, row.path));
  } else {
    await copyFile(join(saved, row.file), join(restore, row.path));
    await chmod(join(restore, row.path), row.mode!);
  }
}
assert.equal(git(restore, 'show', ':notes.txt'), 'staged\n');
assert.equal(await readFile(join(restore, 'notes.txt'), 'utf8'), 'working\r\n');
assert.deepEqual(await readFile(join(restore, 'data.bin')), Buffer.from([0, 254, 255, 0, 42]));
assert.equal(git(restore, 'status', '--porcelain=v1', '-z'), status);

let diffs = 0;
const racing = {
  raw: async (args: string[]) => {
    if (args.includes('diff') && ++diffs === 2)
      await writeFile(join(source, 'notes.txt'), 'newer edit\n');
    return git(source, ...args);
  },
};
await assert.rejects(
  preserveTrackedWorktree(racing, source, base, paths, recovery),
  /worktree changed during recovery/
);
assert.deepEqual(await readdir(recovery), [saved.split('/').at(-1)]);
assert.equal(await readFile(join(source, 'notes.txt'), 'utf8'), 'newer edit\n');
if (process.platform !== 'win32') {
  await symlink(join(source, 'notes.txt'), join(source, 'linked.txt'));
  await assert.rejects(
    preserveTrackedWorktree(reader, source, base, ['linked.txt'], recovery),
    /ordinary worktree files/
  );
}
await assert.rejects(
  preserveTrackedWorktree(reader, source, base, paths, join(source, 'recovery')),
  /outside the worker checkout/
);
await assert.rejects(lstat(join(source, 'recovery')), { code: 'ENOENT' });
assert.deepEqual(await readdir(recovery), [saved.split('/').at(-1)]);
console.log('PASS: restored index and three worktree paths; rejected races and unsafe paths.');

const origin = join(run, 'origin.git');
const workers = join(run, 'workers');
const worker = join(workers, 'finished');
await mkdir(workers);
git(run, 'init', '--quiet', '--bare', origin);
git(source, 'remote', 'add', 'origin', origin);
await mkdir(join(source, '.claude'));
await writeFile(join(source, '.claude', 'settings.local.json'), '{}\n');
git(source, 'add', '.claude/settings.local.json');
git(source, 'commit', '--only', '-qm', 'Track legacy settings', '--', '.claude/settings.local.json');
const releaseBase = git(source, 'rev-parse', 'HEAD').trim();
git(source, 'push', '--quiet', 'origin', 'HEAD:refs/heads/verify');
git(source, 'worktree', 'add', '--quiet', '--detach', worker, releaseBase);
await writeFile(join(worker, 'notes.txt'), 'staged release\n');
git(worker, 'add', 'notes.txt');
await writeFile(join(worker, 'notes.txt'), 'working release\n');
const preserve = { protection: async () => ({ checkout: worker, recoverTracked: true }) };
const untracked = join(worker, 'untracked-deliverable.txt');
await writeFile(untracked, 'human deliverable\n');
const kept = await cleanupOwnedWorktree(worker, [workers], preserve);
assert.equal(kept?.removed, false, JSON.stringify(kept));
assert.equal(await readFile(untracked, 'utf8'), 'human deliverable\n');
await unlink(untracked);
const settings = join(worker, '.claude', 'settings.local.json');
await writeFile(settings, '{"permissions":{"allow":["custom"]}}');
assert.equal((await readWorkerFolder(worker, true)).state, 'leftovers');
const keptSettings = await cleanupOwnedWorktree(worker, [workers], preserve);
assert.equal(keptSettings?.removed, false, JSON.stringify(keptSettings));
assert.equal(await readFile(settings, 'utf8'), '{"permissions":{"allow":["custom"]}}');
await writeFile(settings, JSON.stringify({ env: workerWorkEnvironment(worker) }));
assert.equal((await readWorkerFolder(worker, true)).state, 'clean');
const readLock = () =>
  withCodexArchiveWorktree(worker, workers, async (lock, retain) => {
    retain();
    return lock;
  });
await readLock();
const archiveLock = await readLock();
assert(archiveLock?.existing);
const retained = { ...preserve, archiveLock, confirmRetainedArchive: async () => true };
const recoveryRoot = join(process.env.HYPERNEO_DATA_DIR!, 'work', 'recovery');
const shim = join(run, 'remove-refusal');
await mkdir(shim);
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
await writeFile(join(shim, 'git'), [
  '#!/bin/sh',
  'if [ "$1 $2 $3" = "worktree move --" ]; then',
  `  if [ ! -f "${join(run, 'allow-relocation')}" ]; then`,
  '    echo "synthetic move refusal" >&2; exit 74',
  '  fi',
  '  printf "later staged edit\\n" > "$4/notes.txt"',
  `  "${realGit}" -C "$4" add notes.txt`,
  '  printf "later working edit\\n" > "$4/notes.txt"',
  'fi',
  `exec "${realGit}" "$@"`,
].join('\n') + '\n', { mode: 0o700 });
const originalPath = process.env.PATH;
process.env.PATH = `${shim}:${originalPath}`;
let savedRelease: string[];
try {
  const refused = await cleanupOwnedWorktree(worker, [workers], retained);
  assert(refused && !refused.removed && /synthetic move refusal/.test(refused.reason ?? ''), JSON.stringify(refused));
  savedRelease = await readdir(recoveryRoot);
  assert.equal(savedRelease.length, 1);
  const retryLock = await readLock();
  assert(retryLock?.existing);
  const repeated = await cleanupOwnedWorktree(worker, [workers], { ...retained, archiveLock: retryLock });
  assert.equal(repeated?.removed, false, JSON.stringify(repeated));
  assert.deepEqual(await readdir(recoveryRoot), savedRelease);
} finally {
  process.env.PATH = originalPath;
}
const finalLock = await readLock();
assert(finalLock?.existing);
await writeFile(join(run, 'allow-relocation'), '');
process.env.PATH = `${shim}:${originalPath}`;
const result = await cleanupOwnedWorktree(worker, [workers], { ...retained, archiveLock: finalLock })
  .finally(() => { process.env.PATH = originalPath; });
assert(result?.removed && result.recoveryDirectory, JSON.stringify(result));
assert.equal(result.recoveryDirectory, join(recoveryRoot, savedRelease[0]));
assert.equal(git(source, 'rev-parse', `refs/hyperneo/recovery/${releaseBase}`).trim(), releaseBase);
await assert.rejects(lstat(worker), { code: 'ENOENT' });
const inspection = join(run, 'inspect-release');
git(source, 'worktree', 'add', '--quiet', '--detach', inspection, releaseBase);
git(inspection, 'apply', '--index', join(result.recoveryDirectory, 'staged.patch'));
assert.equal(git(inspection, 'show', ':notes.txt'), 'staged release\n');
assert.equal(await readFile(join(result.recoveryDirectory, 'working-0'), 'utf8'), 'working release\n');
const retainedContainer = (await readdir(result.recoveryDirectory)).find((name) => name.startsWith('checkout-'));
assert(retainedContainer);
const relocated = join(result.recoveryDirectory, retainedContainer, 'worktree');
assert.equal(git(relocated, 'show', ':notes.txt'), 'later staged edit\n');
assert.equal(await readFile(join(relocated, 'notes.txt'), 'utf8'), 'later working edit\n');
assert.deepEqual(await cleanupOwnedWorktree(worker, [workers], preserve), {
  directory: worker,
  removed: true,
});
console.log('PASS: production cleanup kept an untracked deliverable and custom settings, then relocated a worktree. The snapshot and edits made after capture were both recoverable.');

const generatedOnly = join(workers, 'generated-only');
git(source, 'worktree', 'add', '--quiet', '--detach', generatedOnly, releaseBase);
await writeFile(
  join(generatedOnly, '.claude', 'settings.local.json'),
  JSON.stringify({ env: workerWorkEnvironment(generatedOnly) })
);
const generatedResult = await cleanupOwnedWorktree(generatedOnly, [workers], {
  protection: async () => ({ checkout: generatedOnly, recoverTracked: true }),
});
assert.deepEqual(generatedResult, { directory: generatedOnly, removed: true });
await assert.rejects(lstat(generatedOnly), { code: 'ENOENT' });
assert.deepEqual(await readdir(recoveryRoot), savedRelease);
console.log('PASS: reclaimed a generated-only checkout without keeping a recovery copy.');

const ignoredSettings = join(workers, 'ignored-settings');
git(source, 'worktree', 'add', '--quiet', '--detach', ignoredSettings, base);
const ignore = join(source, '.git', 'info', 'exclude');
await writeFile(ignore, (await readFile(ignore, 'utf8')) + '\n/.claude/settings.local.json\n');
await mkdir(join(ignoredSettings, '.claude'));
await writeFile(
  join(ignoredSettings, '.claude', 'settings.local.json'),
  JSON.stringify({ env: workerWorkEnvironment(ignoredSettings) })
);
assert.match(git(ignoredSettings, 'status', '--porcelain', '--ignored'), /^!! \.claude\//m);
assert.deepEqual(
  await cleanupOwnedWorktree(ignoredSettings, [workers], {
    protection: async () => ({ checkout: ignoredSettings, recoverTracked: true }),
  }),
  { directory: ignoredSettings, removed: true }
);
await assert.rejects(lstat(ignoredSettings), { code: 'ENOENT' });
assert.deepEqual(await readdir(recoveryRoot), savedRelease);
console.log('PASS: removed ignored generated settings without retaining the checkout.');

const generatedLate = join(workers, 'generated-late');
git(source, 'worktree', 'add', '--quiet', '--detach', generatedLate, releaseBase);
await writeFile(
  join(generatedLate, '.claude', 'settings.local.json'),
  JSON.stringify({ env: workerWorkEnvironment(generatedLate) })
);
const custom = '{"permissions":{"allow":["custom"]}}\n';
await writeFile(join(shim, 'git'), [
  '#!/bin/sh',
  'if [ "$1 $2 $3" = "worktree move --" ]; then',
  `  printf '%s\\n' '${custom.trimEnd()}' > "$4/.claude/settings.local.json"`,
  'fi',
  `exec "${realGit}" "$@"`,
].join('\n') + '\n', { mode: 0o700 });
process.env.PATH = `${shim}:${originalPath}`;
const late = await cleanupOwnedWorktree(generatedLate, [workers], {
  protection: async () => ({ checkout: generatedLate, recoverTracked: true }),
}).finally(() => { process.env.PATH = originalPath; });
assert(late?.removed && late.recoveryDirectory, JSON.stringify(late));
assert.equal(await readFile(join(late.recoveryDirectory, 'worktree', '.claude', 'settings.local.json'), 'utf8'), custom);
console.log('PASS: kept a custom settings edit made during the move, even with identical Git status.');
