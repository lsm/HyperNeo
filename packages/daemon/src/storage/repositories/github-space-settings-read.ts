import type { Database } from '../sqlite-compat.ts';
import { gitHubSettingsTableForScope } from './github-scope.ts';

function readGitHubSetting(
  db: Database,
  spaceId: string,
  column: 'enabled' | 'polling_intent' | 'filter_current_user',
  fallback: boolean
): boolean {
  const table = gitHubSettingsTableForScope(db, spaceId);
  if (!table) return fallback;
  const row = db
    .prepare(`SELECT ${column} AS value FROM ${table} WHERE space_id = ?`)
    .get(spaceId) as { value: number } | undefined;
  return row ? row.value === 1 : fallback;
}

export function readGitHubSpaceEnabled(db: Database, spaceId: string): boolean {
  return readGitHubSetting(db, spaceId, 'enabled', true);
}

export function readGitHubPollingIntent(db: Database, spaceId: string): boolean {
  return readGitHubSetting(db, spaceId, 'polling_intent', false);
}

export function readGitHubFilterCurrentUser(db: Database, spaceId: string): boolean {
  return readGitHubSetting(db, spaceId, 'filter_current_user', true);
}
