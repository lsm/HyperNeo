import type { Database } from '../sqlite-compat.ts';
import { extensionGitHubTables, schemaTableExists } from '../schema/extensions.ts';

export const GITHUB_SESSION_SCOPE = 'sessions';
const GITHUB_SESSION_TABLES = {
  watched: 'github_session_watched_repos',
  settings: 'github_session_source_settings',
};

export function gitHubTablesForScope(
  spaceId: string
): { watched: string; settings: string } | undefined {
  return spaceId === GITHUB_SESSION_SCOPE ? GITHUB_SESSION_TABLES : extensionGitHubTables()[0];
}

function existingTable(db: Database, table: string | undefined): string | null {
  return table && schemaTableExists(db, table) ? table : null;
}

export function gitHubWatchedTableForScope(db: Database, spaceId: string): string | null {
  return existingTable(db, gitHubTablesForScope(spaceId)?.watched);
}

export function gitHubSettingsTableForScope(db: Database, spaceId: string): string | null {
  return existingTable(db, gitHubTablesForScope(spaceId)?.settings);
}

export function requireGitHubScopeTable(db: Database, spaceId: string): string {
  const table = gitHubWatchedTableForScope(db, spaceId);
  if (!table) throw new Error(`GitHub watch storage is not initialized for scope "${spaceId}"`);
  return table;
}

export function requireGitHubScopeSettingsTable(db: Database, spaceId: string): string {
  const table = gitHubSettingsTableForScope(db, spaceId);
  if (!table) throw new Error(`GitHub settings storage is not initialized for scope "${spaceId}"`);
  return table;
}

export function requireSpaceId(spaceId: string): string {
  if (!spaceId || spaceId.trim().length === 0 || spaceId !== spaceId.trim()) {
    throw new Error('Space id must be non-empty and must not include edge whitespace');
  }
  return spaceId;
}

export function gitHubWatchedTables(db: Database): { table: string; where: string }[] {
  return [
    { table: GITHUB_SESSION_TABLES.watched, where: '1 = 1' },
    ...extensionGitHubTables().map(({ watched }) => ({
      table: watched,
      where: `space_id != '${GITHUB_SESSION_SCOPE}'`,
    })),
  ].filter(({ table }) => schemaTableExists(db, table));
}

export function gitHubWatchedTableForId(db: Database, id: string): string | null {
  const match = gitHubWatchedTables(db).find(({ table, where }) =>
    db.prepare(`SELECT 1 FROM ${table} WHERE id = ? AND ${where} LIMIT 1`).get(id)
  );
  return match?.table ?? null;
}

const WATCHED_UNION_COLUMNS =
  `id, space_id, owner, repo, enabled, webhook_enabled, polling_enabled, webhook_secret, ` +
  `webhook_remote_id, webhook_url, webhook_auto_registered, webhook_active, ` +
  `webhook_last_checked_at, webhook_last_error, webhook_configured_at, last_webhook_at, ` +
  `last_poll_at, poll_cursor, created_at, updated_at`;

const EMPTY_WATCHED_SOURCE =
  `(SELECT NULL AS id, NULL AS space_id, NULL AS owner, NULL AS repo, NULL AS enabled, ` +
  `NULL AS webhook_enabled, NULL AS polling_enabled, NULL AS webhook_secret, ` +
  `NULL AS webhook_remote_id, NULL AS webhook_url, NULL AS webhook_auto_registered, ` +
  `NULL AS webhook_active, NULL AS webhook_last_checked_at, NULL AS webhook_last_error, ` +
  `NULL AS webhook_configured_at, NULL AS last_webhook_at, NULL AS last_poll_at, ` +
  `NULL AS poll_cursor, NULL AS created_at, NULL AS updated_at WHERE 0)`;

export function gitHubWatchedSource(db: Database): string {
  const parts = gitHubWatchedTables(db).map(
    ({ table, where }) => `SELECT ${WATCHED_UNION_COLUMNS} FROM ${table} WHERE ${where}`
  );
  if (parts.length === 0) return EMPTY_WATCHED_SOURCE;
  return `(${parts.join(' UNION ALL ')})`;
}

export function selectGitHubWatchedRows(
  db: Database,
  spaceId: string | undefined,
  filter: string | null = null
): Record<string, unknown>[] {
  const extra = filter ? ` AND ${filter}` : '';
  if (spaceId) {
    const table = gitHubWatchedTableForScope(db, spaceId);
    if (!table) return [];
    return db
      .prepare(`SELECT * FROM ${table} WHERE space_id = ?${extra} ORDER BY owner, repo`)
      .all(spaceId) as Record<string, unknown>[];
  }
  const where = filter ? `WHERE ${filter}` : '';
  return db
    .prepare(`SELECT * FROM ${gitHubWatchedSource(db)} ${where} ORDER BY space_id, owner, repo`)
    .all() as Record<string, unknown>[];
}

export function selectGitHubSpaceJoinedPollingRows(
  db: Database,
  spaceId: string | undefined
): Record<string, unknown>[] {
  const where = spaceId ? `r.space_id = ? AND r.polling_enabled = 1` : `r.polling_enabled = 1`;
  const order = spaceId ? `r.owner, r.repo` : `r.space_id, r.owner, r.repo`;
  const params = spaceId ? [spaceId] : [];
  return extensionGitHubTables().flatMap(({ watched, owners }) => {
    if (!schemaTableExists(db, owners) || !schemaTableExists(db, watched)) return [];
    return db
      .prepare(
        `SELECT r.* FROM ${watched} r
         JOIN ${owners} o ON o.id = r.space_id
         WHERE ${where}
         ORDER BY ${order}`
      )
      .all(...params) as Record<string, unknown>[];
  });
}

export function countGitHubPollingIntentRows(db: Database): number {
  return extensionGitHubTables().reduce((total, { settings, owners }) => {
    if (!schemaTableExists(db, owners) || !schemaTableExists(db, settings)) return total;
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count FROM ${settings} s
         JOIN ${owners} o ON o.id = s.space_id
         WHERE s.polling_intent = 1`
      )
      .get() as { count: number } | undefined;
    return total + (row?.count ?? 0);
  }, 0);
}
