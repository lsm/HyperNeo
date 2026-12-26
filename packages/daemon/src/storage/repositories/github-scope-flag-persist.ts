import type { Database } from '../sqlite-compat.ts';
import { requireGitHubScopeSettingsTable } from './github-scope.ts';

function gitHubScopeFlagWrite(column: 'filter_current_user' | 'polling_intent') {
  return (db: Database, spaceId: string, enabled: boolean, now: number): void => {
    const table = requireGitHubScopeSettingsTable(db, spaceId);
    db.prepare(
      `INSERT INTO ${table} (space_id, enabled, ${column}, created_at, updated_at)
				 VALUES (?, 1, ?, ?, ?)
				 ON CONFLICT(space_id) DO UPDATE SET ${column} = excluded.${column}, updated_at = excluded.updated_at`
    ).run(spaceId, enabled ? 1 : 0, now, now);
  };
}

export const persistGitHubFilterCurrentUser = gitHubScopeFlagWrite('filter_current_user');
export const persistGitHubPollingIntent = gitHubScopeFlagWrite('polling_intent');
