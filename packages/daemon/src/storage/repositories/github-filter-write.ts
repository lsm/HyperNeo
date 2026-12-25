import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { persistGitHubFilterCurrentUser } from './github-filter-persist.ts';

class GitHubFilterWriter {
  constructor(private readonly db: Database) {}

  persist(spaceId: string, enabled: boolean, now: number): void {
    if (!spaceId || spaceId.trim().length === 0 || spaceId !== spaceId.trim()) {
      throw new Error('Space id must be non-empty and must not include edge whitespace');
    }
    persistGitHubFilterCurrentUser(this.db, spaceId, enabled, now);
  }
}

export const gitHubFilterWrites = defineRepositoryOp(
  'github.space.filter.write',
  'write',
  GitHubFilterWriter,
  ['persist'] as const
);
