import type { Database } from '../sqlite-compat.ts';
import { requireGitHubScopeSettingsTable } from './github-scope.ts';

export function upsertGitHubScopeSetting(
  db: Database,
  table: string,
  column: 'enabled' | 'filter_current_user' | 'polling_intent',
  spaceId: string,
  enabled: boolean,
  now: number
): void {
  const [columns, values] =
    column === 'enabled' ? [column, '?, ?'] : [`enabled, ${column}`, '?, 1, ?'];
  db.prepare(
    `INSERT INTO ${table} (space_id, ${columns}, created_at, updated_at)
				 VALUES (${values}, ?, ?)
				 ON CONFLICT(space_id) DO UPDATE SET ${column} = excluded.${column}, updated_at = excluded.updated_at`
  ).run(spaceId, enabled ? 1 : 0, now, now);
}

function gitHubScopeFlagWrite(column: 'filter_current_user' | 'polling_intent') {
  return (db: Database, spaceId: string, enabled: boolean, now: number): void => {
    const table = requireGitHubScopeSettingsTable(db, spaceId);
    upsertGitHubScopeSetting(db, table, column, spaceId, enabled, now);
  };
}

export const persistGitHubFilterCurrentUser = gitHubScopeFlagWrite('filter_current_user');
export const persistGitHubPollingIntent = gitHubScopeFlagWrite('polling_intent');
