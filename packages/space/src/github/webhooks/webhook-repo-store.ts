import type { GitHubWatchedRepo } from '../../../../daemon/src/lib/external-events/github/github-repository.ts';
import {
  gitHubWatchedSource,
  gitHubWatchedTableForId,
  gitHubWatchedTables,
} from '../../../../daemon/src/storage/repositories/github-scope.ts';
import { findGitHubWatchedRepoById } from '../../../../daemon/src/storage/repositories/github-watched-repo-lookups.ts';
import { mapGitHubWatchedRepo } from '../../../../daemon/src/storage/repositories/github-watched-repos-read.ts';
import type { Database as BunDatabase } from '../../../../daemon/src/storage/sqlite-compat.ts';

export function listWebhookValidationRepos(db: BunDatabase): GitHubWatchedRepo[] {
  return (
    db
      .prepare(
        `SELECT * FROM ${gitHubWatchedSource(db)} WHERE webhook_enabled = 1 AND webhook_secret IS NOT NULL`
      )
      .all() as Record<string, unknown>[]
  ).map((r) => mapGitHubWatchedRepo(r));
}

export function getAutoRegisteredRepo(
  db: BunDatabase,
  owner: string,
  repo: string,
  webhookUrl: string
): GitHubWatchedRepo | null {
  const row = db
    .prepare(
      `SELECT * FROM ${gitHubWatchedSource(db)}
       WHERE lower(owner)=lower(?) AND lower(repo)=lower(?) AND webhook_auto_registered = 1
         AND webhook_remote_id IS NOT NULL AND webhook_secret IS NOT NULL AND webhook_url = ?
       ORDER BY updated_at DESC LIMIT 1`
    )
    .get(owner, repo, webhookUrl) as Record<string, unknown> | undefined;
  return row ? mapGitHubWatchedRepo(row) : null;
}

export function countAutoRegisteredHookRefs(
  db: BunDatabase,
  owner: string,
  repo: string,
  webhookRemoteId: number
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM ${gitHubWatchedSource(db)}
       WHERE lower(owner)=lower(?) AND lower(repo)=lower(?) AND webhook_auto_registered = 1
         AND webhook_remote_id = ?`
    )
    .get(owner, repo, webhookRemoteId) as { count: number } | undefined;
  return row?.count ?? 0;
}

export function updateSharedAutoHook(
  db: BunDatabase,
  params: {
    owner: string;
    repo: string;
    previousWebhookRemoteId: number;
    webhookRemoteId: number;
    webhookSecret: string;
    webhookUrl: string;
    webhookActive: boolean | null;
    webhookLastCheckedAt: number;
    webhookConfiguredAt: number;
  }
): void {
  db.transaction(() => {
    for (const { table, where } of gitHubWatchedTables(db)) {
      db.prepare(
        `UPDATE ${table}
	         SET webhook_remote_id = ?, webhook_secret = ?, webhook_url = ?, webhook_active = ?, webhook_last_checked_at = ?,
	             webhook_last_error = NULL, webhook_configured_at = ?, updated_at = ?
	         WHERE lower(owner)=lower(?) AND lower(repo)=lower(?) AND webhook_auto_registered = 1
	           AND webhook_remote_id = ? AND ${where}`
      ).run(
        params.webhookRemoteId,
        params.webhookSecret,
        params.webhookUrl,
        params.webhookActive === null ? null : params.webhookActive ? 1 : 0,
        params.webhookLastCheckedAt,
        params.webhookConfiguredAt,
        Date.now(),
        params.owner,
        params.repo,
        params.previousWebhookRemoteId
      );
    }
  })();
}

export function updateSharedWebhookStatus(
  db: BunDatabase,
  owner: string,
  repo: string,
  webhookRemoteId: number,
  status: {
    active?: boolean | null;
    lastCheckedAt?: number | null;
    lastError?: string | null;
  }
): void {
  const rows = db
    .prepare(
      `SELECT id FROM ${gitHubWatchedSource(db)}
       WHERE lower(owner)=lower(?) AND lower(repo)=lower(?) AND webhook_auto_registered = 1
         AND webhook_remote_id = ?`
    )
    .all(owner, repo, webhookRemoteId) as { id: string }[];
  for (const row of rows) {
    updateWebhookStatus(db, row.id, status);
  }
}

export function markWebhookReceived(db: BunDatabase, id: string): void {
  const table = gitHubWatchedTableForId(db, id);
  if (!table) return;
  db.prepare(
    `UPDATE ${table}
       SET last_webhook_at = ?,
           webhook_last_error = CASE
             WHEN webhook_active = 0 THEN webhook_last_error
             ELSE NULL
           END,
           updated_at = ?
       WHERE id = ?`
  ).run(Date.now(), Date.now(), id);
}

export function updateWebhookStatus(
  db: BunDatabase,
  id: string,
  status: {
    active?: boolean | null;
    lastCheckedAt?: number | null;
    lastError?: string | null;
  }
): void {
  const existing = findGitHubWatchedRepoById(db, id);
  if (!existing) return;
  const table = gitHubWatchedTableForId(db, id);
  if (!table) return;
  db.prepare(
    `UPDATE ${table}
	         SET webhook_active = ?, webhook_last_checked_at = ?, webhook_last_error = ?, updated_at = ?
	         WHERE id = ?`
  ).run(
    status.active === undefined
      ? existing.webhookActive === null
        ? null
        : existing.webhookActive
          ? 1
          : 0
      : status.active === null
        ? null
        : status.active
          ? 1
          : 0,
    status.lastCheckedAt ?? existing.webhookLastCheckedAt,
    status.lastError === undefined ? existing.webhookLastError : status.lastError,
    Date.now(),
    id
  );
}
