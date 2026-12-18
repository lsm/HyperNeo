import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { gitHubWatchedSource } from './github-scope.ts';
import { findGitHubWatchedRepo } from './github-watched-repo-lookups.ts';

export const gitHubWatchedRepoRead = defineDbOp({
  name: 'github.watched.lookup.read',
  mode: 'read',
  run: (db: Database, input: { spaceId: string; owner: string; repo: string }) =>
    findGitHubWatchedRepo(db, input.spaceId, input.owner, input.repo),
});

export const gitHubHookCountRead = defineDbOp({
  name: 'github.watched.hook-count.read',
  mode: 'read',
  run: (db: Database, _input: Record<string, never>) => {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count FROM ${gitHubWatchedSource(db)} WHERE webhook_auto_registered = 1 AND webhook_remote_id IS NOT NULL`
      )
      .get() as { count: number } | undefined;
    return row?.count ?? 0;
  },
});
