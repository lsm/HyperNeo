import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { WorkspaceHistoryRepository } from './workspace-history-repository.ts';

const OPEN = `status IN ('active', 'paused', 'pending_worktree_choice')`;
const OWN_SESSIONS = `space_id IS NULL AND room_id IS NULL AND id NOT LIKE 'neo:%' AND type IN ('worker', 'general')`;
const FOLDER =
  "COALESCE(main_repo_path, json_extract(metadata, '$.executionProjectPath'), workspace_path)";
const PROCESSING = `CASE WHEN json_valid(processing_state) THEN CASE
  WHEN json_extract(processing_state, '$.status') = 'interrupted'
    AND json_extract(processing_state, '$.reason') = 'restart' THEN 'interrupted_by_restart'
  ELSE json_extract(processing_state, '$.status') END END`;
const SESSION_COLUMNS = `id, title, status, ${FOLDER} AS folder, last_active_at AS lastActiveAt,
  ${PROCESSING} AS processing,
  CASE WHEN json_extract(metadata, '$.queryFailureEpisode.failed') = 1
    THEN json_extract(metadata, '$.queryFailureEpisode.id') END AS queryFailureId,
  json_extract(metadata, '$.queryFailureEpisode.error') AS queryFailureError`;
const CLOSED_SESSIONS = 500;

export interface HyperneoPlaceRow {
  folder: string | null;
  openCount: number;
  archivedCount: number;
  known: number;
  lastActiveAt: string | null;
}

export interface HyperneoSessionRow {
  id: string;
  title: string;
  status: string;
  folder: string | null;
  processing: string | null;
  lastActiveAt: string | null;
  toolProfile?: string | null;
  pendingQuestionJson?: string | null;
  branch?: string | null;
  directory?: string | null;
  queryFailureId?: string | null;
  queryFailureError?: string | null;
}

function readHyperneoPlaces(db: Database): HyperneoPlaceRow[] {
  return db
    .prepare(
      `SELECT folder, SUM(open) AS openCount, SUM(archived) AS archivedCount, MAX(known) AS known,
         MAX(lastActiveAt) AS lastActiveAt
         FROM (
           SELECT ${FOLDER} AS folder, CASE WHEN ${OPEN} THEN 1 ELSE 0 END AS open,
             CASE WHEN status = 'archived' THEN 1 ELSE 0 END AS archived, 0 AS known,
             last_active_at AS lastActiveAt
             FROM sessions WHERE ${OWN_SESSIONS}
           UNION ALL
           SELECT path, 0, 0, 1, strftime('%Y-%m-%dT%H:%M:%fZ', last_used_at / 1000.0, 'unixepoch')
             FROM workspace_history
         )
        GROUP BY folder`
    )
    .all() as HyperneoPlaceRow[];
}

function readHyperneoSessions(
  db: Database,
  includeClosed: boolean,
  idPrefix = ''
): HyperneoSessionRow[] {
  return db
    .prepare(
      `WITH picked AS (
         SELECT rowid AS position, 0 AS closed FROM sessions
          WHERE ${OWN_SESSIONS} AND ${OPEN} AND substr(id, 1, length(?2)) = ?2
         UNION ALL
         SELECT * FROM (SELECT rowid, 1 FROM sessions
           WHERE ${OWN_SESSIONS} AND ?1 = 1 AND NOT ${OPEN}
             AND substr(id, 1, length(?2)) = ?2
           ORDER BY last_active_at DESC, rowid LIMIT ${CLOSED_SESSIONS}))
       SELECT ${SESSION_COLUMNS} FROM picked CROSS JOIN sessions ON sessions.rowid = picked.position
        ORDER BY last_active_at DESC, picked.closed, picked.position`
    )
    .all(includeClosed ? 1 : 0, idPrefix) as HyperneoSessionRow[];
}

export function readHyperneoSession(db: Database, id: string): HyperneoSessionRow | null {
  const row = db
    .prepare(
      `SELECT ${SESSION_COLUMNS}, json_extract(config, '$.toolProfile') AS toolProfile,
         CASE WHEN json_valid(processing_state)
           THEN json_extract(processing_state, '$.pendingQuestion') END AS pendingQuestionJson,
         COALESCE(worktree_branch, git_branch) AS branch,
         COALESCE(worktree_path, workspace_path) AS directory
         FROM sessions WHERE id = ? AND ${OWN_SESSIONS}`
    )
    .get(id) as HyperneoSessionRow | null | undefined;
  return row ?? null;
}

class HyperneoAdapterReader {
  constructor(private db: Database) {}

  find(includeClosed: boolean, idPrefix?: string) {
    return {
      places: readHyperneoPlaces(this.db),
      sessions: readHyperneoSessions(this.db, includeClosed, idPrefix),
      projects: new WorkspaceHistoryRepository(this.db).projects(),
    };
  }

  sessions() {
    return readHyperneoSessions(this.db, true);
  }
}

export const hyperneoAdapterReads = defineRepositoryOp(
  'hyperneo.adapterReads',
  'read',
  HyperneoAdapterReader,
  ['find', 'sessions'] as const
);
