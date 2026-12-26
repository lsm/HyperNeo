import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { requireSpaceId } from './github-scope.ts';
import { persistGitHubFilterCurrentUser } from './github-filter-persist.ts';

class GitHubFilterWriter {
  constructor(private readonly db: Database) {}

  persist(spaceId: string, enabled: boolean, now: number): void {
    requireSpaceId(spaceId);
    persistGitHubFilterCurrentUser(this.db, spaceId, enabled, now);
  }
}

export const gitHubFilterWrites = defineRepositoryOp(
  'github.space.filter.write',
  'write',
  GitHubFilterWriter,
  ['persist'] as const
);
