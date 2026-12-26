import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { requireSpaceId } from './github-scope.ts';
import { persistGitHubSpaceEnabled } from './github-space-enabled-persist.ts';

class GitHubSpaceEnabledWriter {
  constructor(private readonly db: Database) {}

  persist(spaceId: string, enabled: boolean, now: number): number {
    requireSpaceId(spaceId);
    return persistGitHubSpaceEnabled(this.db, spaceId, enabled, now);
  }
}

export const gitHubSpaceEnabledWrites = defineRepositoryOp(
  'github.space.enabled.write',
  'write',
  GitHubSpaceEnabledWriter,
  ['persist'] as const
);
