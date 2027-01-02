import { AsyncLocalStorage } from 'node:async_hooks';
import { realpath } from 'node:fs/promises';
import { randomInt } from 'node:crypto';
import type { Database } from '../../storage/database.ts';
import {
  workCleanupReads,
  workCleanupWrites,
} from '../../storage/repositories/work-cleanup-worker.ts';
import {
  WORKTREE_MARKED,
  WORKTREE_REFERENCED,
  worktreeKeepMarker,
} from '../drivers/work-placement.ts';
import type { WorkArchived, WorkRef } from '../drivers/types.ts';

const sweep = new AsyncLocalStorage<{ db: Database; marked?: Promise<Set<string>> }>();

export function withWorktreeProtection<T>(db: Database, run: () => T): T {
  return sweep.run({ db }, run);
}

export const protectWorktree =
  (db: Database, ref: WorkRef) =>
  async (directory: string, project?: string, recheckKept = false) => {
    const pass = sweep.getStore();
    let prior: { root: string; marked: boolean } | undefined;
    if (!recheckKept && pass?.db.gateway === db.gateway) {
      pass.marked ??= db.gateway
        .call(workCleanupReads, 'markedDirectories')
        .then((paths) => new Set(paths))
        .catch((error: unknown) => {
          delete pass.marked;
          throw error;
        });
      const marked = await pass.marked;
      const root = await realpath(directory).catch(() => directory);
      prior = { root, marked: marked.has(directory) || marked.has(root) };
    }
    const protection = await db.gateway.call(
      workCleanupReads,
      'protection',
      directory,
      ref,
      project,
      recheckKept,
      prior
    );
    if (protection === 'unowned') return 'The daemon does not own this worktree; kept.';
    if (protection === 'referenced') return WORKTREE_REFERENCED;
    if (protection === 'marked') return WORKTREE_MARKED;
    if (protection === 'human_input') return 'The archived session has human input; kept.';
  };

export async function recordWorktreeKeep(db: Database, worktree?: WorkArchived['worktree']) {
  if (worktree?.reason && worktreeKeepMarker(worktree.reason))
    await db.gateway.call(workCleanupWrites, 'markGone', `keep:${worktree.directory}`, Date.now());
}

export const recordWorktreeHistory = (db: Database, repository: string) =>
  db.gateway.call(
    workCleanupWrites,
    'markGone',
    `history:${repository}`,
    randomInt(2 ** 48 - 1),
    true
  );
