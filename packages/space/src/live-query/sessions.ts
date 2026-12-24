import type { TableChangeScope } from '../../../daemon/src/storage/reactive-database.ts';
import type { Database as BunDatabase } from '../../../daemon/src/storage/sqlite-compat.ts';

export const DEBOUNCE_SPACE_SESSIONS_MS = 150;

export const SPACE_SESSIONS_BY_SPACE_SQL = `
SELECT
  s.id as id,
  s.title as title,
  s.status as status,
  CASE WHEN json_valid(s.processing_state) THEN json_remove(s.processing_state, '$.heldPrompt') ELSE s.processing_state END as processingState,
  -- Read the maintained counter directly instead of a correlated COUNT(*) over
  -- sdk_messages per session (previously ~92ms warm for dev-neokai, re-run every
  -- 150ms debounce). SDKMessageRepository keeps this in sync with the same
  -- visibility predicate (top-level rows, non-deferred user rows, non-hidden
  -- subtypes) on every sdk_messages mutation.
  s.visible_message_count as messageCount,
  (unixepoch(s.last_active_at) - 0) * 1000 as lastActiveAt,
  s.parent_id as parentSessionId,
  json_extract(s.metadata, '$.clone.returnedAt') as returnedAt,
  json_extract(s.session_context, '$.taskId') as taskId
FROM sessions s
WHERE s.space_id = ? AND s.status != 'archived' AND s.type != 'space_chat'
ORDER BY s.last_active_at DESC, s.id DESC
`.trim();

export function mapSpaceSessionRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    processingState: (row.processingState as string | null) ?? undefined,
    messageCount: Number(row.messageCount ?? 0),
    lastActiveAt: Number(row.lastActiveAt ?? 0),
    parentSessionId: (row.parentSessionId as string | null) ?? null,
    returnedAt: (row.returnedAt as string | null) ?? null,
    taskId: (row.taskId as string | null) ?? null,
  };
}

export function buildSpaceSessionsScopeFilter(
  params: ReadonlyArray<unknown>,
  db: BunDatabase
): (scope: TableChangeScope) => boolean {
  const spaceId = params[0] as string;
  const sessionSpaceStmt = db.prepare('SELECT space_id FROM sessions WHERE id = ?');

  return (scope) => {
    if (scope.spaceId === spaceId) return true;

    if (!scope.sessionId) return true;

    try {
      const row = sessionSpaceStmt.get(scope.sessionId) as { space_id: string | null } | undefined;
      return row === undefined || row.space_id === spaceId;
    } catch {
      return true;
    }
  };
}
