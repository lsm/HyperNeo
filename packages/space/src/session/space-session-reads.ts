import {
  parseJsonValue,
  parseProcessingState,
} from '../../../daemon/src/lib/session/session-reads.ts';
import type { Database as BunDatabase } from '../../../daemon/src/storage/sqlite-compat.ts';

export type SpaceSessionStatusFilter =
  'active' | 'idle' | 'waiting_for_input' | 'error' | 'archived';

export type SpaceSessionTypeFilter = 'worker' | 'agent';

export interface SpaceSessionRow {
  id: string;
  title: string;
  workspace_path: string | null;
  created_at: string;
  last_active_at: string;
  status: string;
  metadata: string | null;
  is_worktree: number;
  git_branch: string | null;
  processing_state: string | null;
  type: string | null;
  session_context: string | null;
}

export interface SpaceSessionSummary {
  id: string;
  title: string;
  status: string;
  type: SpaceSessionTypeFilter;
  processing_state: Record<string, unknown>;
  created_at: string;
  last_active_at: string;
  is_worktree: boolean;
  git_branch: string | null;
  workspace_path: string | null;
}

export const SPACE_SESSION_LIMIT_MAX = 100;

export const SPACE_SESSION_LIMIT_DEFAULT = 50;

export const SESSION_DETAIL_MESSAGE_LIMIT = 5;

const SPACE_SESSION_COLUMNS = `id, title, workspace_path, created_at, last_active_at, status, metadata,
                is_worktree, git_branch, processing_state, type, session_context`;

function normalizeProcessingStatus(row: SpaceSessionRow): SpaceSessionStatusFilter {
  if (row.status === 'archived') return 'archived';
  const state = parseProcessingState(row.processing_state);
  const status = typeof state.status === 'string' ? state.status : 'idle';
  if (
    status === 'processing' ||
    status === 'queued' ||
    status === 'running' ||
    status === 'rate_limit_cooldown'
  ) {
    return 'active';
  }
  if (status === 'waiting_for_input') return 'waiting_for_input';
  if (status === 'error') return 'error';
  return 'idle';
}

function sessionKind(row: SpaceSessionRow): SpaceSessionTypeFilter {
  const context = parseJsonValue(row.session_context) as Record<string, unknown> | null;
  return typeof context?.taskId === 'string' ? 'worker' : 'agent';
}

export function rowToSessionSummary(row: SpaceSessionRow): SpaceSessionSummary {
  return {
    id: row.id,
    title: row.title,
    status: normalizeProcessingStatus(row),
    type: sessionKind(row),
    processing_state: parseProcessingState(row.processing_state),
    created_at: row.created_at,
    last_active_at: row.last_active_at,
    is_worktree: row.is_worktree === 1,
    git_branch: row.git_branch,
    workspace_path: row.workspace_path,
  };
}

export function getSpaceSessionRow(
  db: BunDatabase,
  spaceId: string,
  sessionId: string
): SpaceSessionRow | null {
  const row = db
    .prepare(
      `SELECT ${SPACE_SESSION_COLUMNS}
           FROM sessions
          WHERE id = ?
            AND space_id = ?
          LIMIT 1`
    )
    .get(sessionId, spaceId) as SpaceSessionRow | undefined;
  return row ?? null;
}

export function listSpaceSessionRows(
  db: BunDatabase,
  spaceId: string,
  filters: { status?: SpaceSessionStatusFilter; type?: SpaceSessionTypeFilter },
  limit: number,
  offset: number
): SpaceSessionRow[] {
  const clauses = [`space_id = ?`];
  const params: Array<string | number> = [spaceId];
  const processingStatus = `COALESCE(json_extract(processing_state, '$.status'), 'idle')`;
  if (filters.status === 'archived') {
    clauses.push(`status = 'archived'`);
  } else if (filters.status === 'active') {
    clauses.push(`status != 'archived'`);
    clauses.push(
      `${processingStatus} IN ('processing', 'queued', 'running', 'rate_limit_cooldown')`
    );
  } else if (filters.status === 'waiting_for_input' || filters.status === 'error') {
    clauses.push(`status != 'archived'`);
    clauses.push(`${processingStatus} = ?`);
    params.push(filters.status);
  } else if (filters.status === 'idle') {
    clauses.push(`status != 'archived'`);
    clauses.push(
      `${processingStatus} NOT IN ('processing', 'queued', 'running', 'rate_limit_cooldown', 'waiting_for_input', 'error')`
    );
  }
  if (filters.type === 'worker') {
    clauses.push(`task_id IS NOT NULL`);
  } else if (filters.type === 'agent') {
    clauses.push(`task_id IS NULL`);
  }
  params.push(limit, offset);
  return db
    .prepare(
      `SELECT ${SPACE_SESSION_COLUMNS}
           FROM sessions
          WHERE ${clauses.join(' AND ')}
          ORDER BY last_active_at DESC
          LIMIT ? OFFSET ?`
    )
    .all(...params) as SpaceSessionRow[];
}
