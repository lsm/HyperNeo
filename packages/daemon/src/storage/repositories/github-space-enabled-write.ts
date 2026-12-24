import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { persistGitHubSpaceEnabled } from './github-space-enabled-persist.ts';

class GitHubSpaceEnabledWriter {
  constructor(private readonly db: Database) {}

  persist(spaceId: string, enabled: boolean, now: number): number {
    if (!spaceId || spaceId.trim().length === 0 || spaceId !== spaceId.trim()) {
      throw new Error('Space id must be non-empty and must not include edge whitespace');
    }
    return persistGitHubSpaceEnabled(this.db, spaceId, enabled, now);
  }
}

export const gitHubSpaceEnabledWrites = defineRepositoryOp(
  'github.space.enabled.write',
  'write',
  GitHubSpaceEnabledWriter,
  ['persist'] as const
);
