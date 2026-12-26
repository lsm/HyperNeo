import type { Database } from '../sqlite-compat.ts';
import { requireGitHubScopeSettingsTable, requireGitHubScopeTable } from './github-scope.ts';
import { upsertGitHubScopeSetting } from './github-scope-flag-persist.ts';

export function persistGitHubSpaceEnabled(
  db: Database,
  spaceId: string,
  enabled: boolean,
  now: number
): number {
  const settingsTable = requireGitHubScopeSettingsTable(db, spaceId);
  const watchedTable = requireGitHubScopeTable(db, spaceId);
  upsertGitHubScopeSetting(db, settingsTable, 'enabled', spaceId, enabled, now);
  return db
    .prepare(`UPDATE ${watchedTable} SET enabled = ?, updated_at = ? WHERE space_id = ?`)
    .run(enabled ? 1 : 0, now, spaceId).changes;
}
