import type { Database } from '../sqlite-compat.ts';
import type {
  GitHubEventExtensionRepository,
  GitHubWatchedRepo,
} from '../../lib/external-events/github/github-repository.ts';
import { gitHubWatchedTableForId } from './github-scope.ts';
type Params = Parameters<GitHubEventExtensionRepository['upsertWatchedRepo']>[0];

function flag(next: boolean | undefined, current: boolean): number {
  return (next === undefined ? current : next) ? 1 : 0;
}

export function persistGitHubWatchedRepoUpdate(
  db: Database,
  params: Params,
  existing: GitHubWatchedRepo,
  now: number
): void {
  const table = gitHubWatchedTableForId(db, existing.id);
  if (!table) return;
  const active = params.webhookActive === undefined ? existing.webhookActive : params.webhookActive;
  db.prepare(
    `UPDATE ${table}
						 SET enabled = ?, webhook_enabled = ?, polling_enabled = ?, webhook_secret = COALESCE(?, webhook_secret),
						     webhook_remote_id = COALESCE(?, webhook_remote_id), webhook_url = COALESCE(?, webhook_url),
						     webhook_auto_registered = ?, webhook_active = ?, webhook_last_checked_at = COALESCE(?, webhook_last_checked_at),
						     webhook_last_error = ?, webhook_configured_at = COALESCE(?, webhook_configured_at), updated_at = ?
						 WHERE id = ?`
  ).run(
    flag(params.enabled, existing.enabled),
    flag(params.webhookEnabled, existing.webhookEnabled),
    flag(params.pollingEnabled, existing.pollingEnabled),
    params.webhookSecret ?? null,
    params.webhookRemoteId ?? null,
    params.webhookUrl ?? null,
    flag(params.webhookAutoRegistered, existing.webhookAutoRegistered),
    active === null ? null : active ? 1 : 0,
    params.webhookLastCheckedAt ?? null,
    params.webhookLastError === undefined ? existing.webhookLastError : params.webhookLastError,
    params.webhookConfiguredAt ?? null,
    now,
    existing.id
  );
}
