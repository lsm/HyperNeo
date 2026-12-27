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

export const protectWorktree =
  (db: Database, ref: WorkRef) =>
  async (directory: string, project?: string, recheckKept = false) => {
    const protection = await db.gateway.call(
      workCleanupReads,
      'protection',
      directory,
      ref,
      project,
      recheckKept
    );
    if (protection === 'unowned') return 'The daemon does not own this worktree; kept.';
    if (protection === 'referenced') return WORKTREE_REFERENCED;
    if (protection === 'marked') return WORKTREE_MARKED;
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
