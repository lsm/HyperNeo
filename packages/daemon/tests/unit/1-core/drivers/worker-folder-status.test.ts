import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { WorkRef } from '../../../../src/lib/drivers/types.ts';
import {
  createWorkVerbOperations,
  type WorkVerbDeps,
} from '../../../../src/lib/drivers/work-operations.ts';
import { readWorkerFolder } from '../../../../src/lib/drivers/worker-folder-status.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';

let root: string;
let repo: string;
let worktree: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });
const write = (folder: string, path: string, text = path) => {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), text);
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'worker-folder-')));
  repo = join(root, 'repo');
  worktree = join(root, 'worktrees', 'one');
  mkdirSync(repo);
  git(repo, 'init', '--quiet');
  write(repo, 'kept.txt');
  write(repo, '.gitignore', '*.log\nnode_modules\n');
  git(repo, 'add', '.');
  git(repo, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'start');
  git(repo, 'worktree', 'add', '--quiet', '--detach', worktree);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('readWorkerFolder', () => {
  test('a committed worktree is clean', async () => {
    expect(await readWorkerFolder(worktree)).toEqual({ state: 'clean' });
  });

  test('edited, untracked and ignored files are all leftovers', async () => {
    write(worktree, 'kept.txt', 'edited');
    write(worktree, 'scratch/probe.ts');
    write(worktree, 'scratch.log');
    const folder = await readWorkerFolder(worktree);
    expect(folder).toMatchObject({ state: 'leftovers', count: 3 });
    expect(folder.state === 'leftovers' && [...folder.paths].sort()).toEqual([
      'kept.txt',
      'scratch.log',
      'scratch/probe.ts',
    ]);
  });

  test('names the first 20 files and counts the rest', async () => {
    for (let index = 0; index < 25; index++) write(worktree, `node_modules/${index}.js`);
    const folder = await readWorkerFolder(worktree);
    expect(folder).toMatchObject({ state: 'leftovers', count: 25 });
    expect(folder.state === 'leftovers' && folder.paths.length).toBe(20);
  });

  test("the daemon's untracked settings file is not a leftover, a tracked change to it is", async () => {
    write(worktree, '.claude/settings.local.json', '{}');
    expect(await readWorkerFolder(worktree)).toEqual({ state: 'clean' });
    git(worktree, 'add', '-f', '.claude/settings.local.json');
    expect(await readWorkerFolder(worktree)).toEqual({
      state: 'leftovers',
      paths: ['.claude/settings.local.json'],
      count: 1,
    });
  });

  test('a file that only borrows the Finder name is a leftover', async () => {
    write(worktree, '.DS_Store', 'notes');
    expect(await readWorkerFolder(worktree)).toMatchObject({ paths: ['.DS_Store'] });
  });

  test('a marked clone is read like a worktree, an unmarked checkout is not owned', async () => {
    write(repo, 'new.txt');
    expect(await readWorkerFolder(repo)).toEqual({ state: 'not_owned' });
    write(repo, '.git/hyperneo-source-checkout', '/source');
    expect(await readWorkerFolder(repo)).toMatchObject({ paths: ['new.txt'] });
  });

  test('tells a missing folder, a plain folder and an unrecorded checkout apart', async () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    expect(await readWorkerFolder(join(root, 'missing'))).toEqual({ state: 'gone' });
    expect(await readWorkerFolder(plain)).toEqual({ state: 'not_git' });
    expect(await readWorkerFolder(null)).toEqual({ state: 'not_owned' });
  });

  test('a broken checkout is an error, never clean', async () => {
    writeFileSync(join(git(worktree, 'rev-parse', '--absolute-git-dir').trim(), 'index'), 'broken');
    await expect(readWorkerFolder(worktree)).rejects.toThrow();
  });
});

describe('work.folder.status', () => {
  const invoke = async (ref: WorkRef, deps: Partial<WorkVerbDeps>) => {
    const registry = createOperationRegistry(
      createWorkVerbOperations({
        adapters: () => [],
        daemonName: 'here',
        remote: { invoke: async () => ({}) } as unknown as WorkVerbDeps['remote'],
        ...deps,
      })
    );
    const outcome = await invokeOperation(
      registry,
      'work.folder.status',
      { ref },
      { source: 'internal', role: 'neo' }
    );
    return outcome.kind === 'completed' ? outcome.value : outcome;
  };

  test('reads the checkout recorded for a local worker', async () => {
    write(worktree, 'left.txt');
    expect(
      await invoke(
        { adapter: 'codex-desktop', id: 'worker' },
        { workerCheckout: async ({ id }) => (id === 'worker' ? worktree : null) }
      )
    ).toEqual({ ok: true, value: { state: 'leftovers', paths: ['left.txt'], count: 1 } });
  });

  test('asks the daemon that owns a remote worker', async () => {
    const calls: unknown[][] = [];
    const value = { ok: true, value: { state: 'clean' } };
    const remote = {
      invoke: async (...args: unknown[]) => {
        calls.push(args.slice(0, 3));
        return value;
      },
    } as unknown as WorkVerbDeps['remote'];
    const ref = { adapter: 'codex-desktop', id: 'worker', daemon: 'other' };
    expect(await invoke(ref, { remote })).toEqual(value);
    expect(calls).toEqual([
      ['other', 'work.folder.status', { ref: { adapter: 'codex-desktop', id: 'worker' } }],
    ]);
  });

  test('a failed read and a failed forward are refusals', async () => {
    const down = {
      invoke: async () => {
        throw new Error('offline');
      },
    } as unknown as WorkVerbDeps['remote'];
    const ref = { adapter: 'codex-desktop', id: 'worker' };
    expect(await invoke({ ...ref, daemon: 'other' }, { remote: down })).toMatchObject({
      ok: false,
      detail: 'offline',
    });
    expect(
      await invoke(ref, {
        workerCheckout: async () => {
          throw new Error('database closed');
        },
      })
    ).toMatchObject({ ok: false, detail: 'database closed' });
  });
});
