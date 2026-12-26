import type {
  DaemonInventoryEntry,
  DaemonInventoryPage,
} from '@hyperneo/shared/types/daemon-snapshot';
import type { Database } from '../sqlite-compat.ts';
import {
  type ExtensionInventorySource,
  extensionInventorySources,
  extensionSessionCondition,
  schemaTableExists,
} from '../schema/extensions.ts';

const SESSION_SOURCE: ExtensionInventorySource = {
  kind: 'session',
  table: 'sessions',
  query: `SELECT id, title AS name, status, last_active_at AS updatedAt,
    COALESCE(main_repo_path, json_extract(metadata, '$.executionProjectPath'), workspace_path) AS workspacePath,
    space_id AS spaceId, parent_id AS parentSessionId FROM sessions`,
  visible: "status != 'archived'",
};

type InventoryRow = Omit<DaemonInventoryEntry, 'updatedAt' | 'links' | 'workspacePath'> & {
  updatedAt: string | number;
  workspacePath?: string | null;
} & Partial<
    Record<
      | 'spaceId'
      | 'sessionId'
      | 'parentSessionId'
      | 'workflowId'
      | 'workflowRunId'
      | 'goalId'
      | 'evolutionScopeId',
      string | null
    >
  >;

const LINKS = [
  ['space', 'spaceId'],
  ['session', 'sessionId'],
  ['session', 'parentSessionId'],
  ['workflow', 'workflowId'],
  ['workflow_run', 'workflowRunId'],
  ['goal', 'goalId'],
  ['evolution_scope', 'evolutionScopeId'],
] as const;

export interface SessionInspectionRecord {
  id: string;
  name: string;
  status: string;
  lastActiveAt: string;
  workspacePath: string | null;
  processingStatus: string | null;
  scopeOwned: number;
  neoBound: number;
}

function entryFromRow(row: InventoryRow): DaemonInventoryEntry {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : Date.parse(row.updatedAt),
    workspacePath: row.workspacePath ?? null,
    links: LINKS.flatMap(([kind, key]) => (row[key] ? [{ kind, id: row[key] }] : [])),
  };
}

export class DaemonInventoryRepository {
  constructor(private readonly db: Database) {}

  readSession(sessionId: string): SessionInspectionRecord | null {
    const owned = extensionSessionCondition(this.db, 'ownedSessions');
    return (
      (this.db
        .prepare(`SELECT s.id, s.title AS name, s.status,
      s.last_active_at AS lastActiveAt, COALESCE(s.main_repo_path, json_extract(s.metadata, '$.executionProjectPath'), s.workspace_path) AS workspacePath,
      CASE WHEN json_valid(s.processing_state) THEN
        CASE WHEN json_type(s.processing_state, '$.status') = 'text'
          THEN json_extract(s.processing_state, '$.status') ELSE NULL END
        ELSE s.processing_state END AS processingStatus,
      (s.space_id IS NOT NULL OR s.task_id IS NOT NULL OR COALESCE(s.type, 'worker') != 'worker'
        OR CASE WHEN s.session_context IS NULL THEN 0 WHEN json_valid(s.session_context) THEN
          json_type(s.session_context) != 'object'
          OR json_type(s.session_context, '$.spaceId') IS NOT NULL
          OR json_type(s.session_context, '$.taskId') IS NOT NULL
          OR json_type(s.session_context, '$.roomId') IS NOT NULL
          OR json_type(s.session_context, '$.lobbyId') IS NOT NULL ELSE 1 END
        OR ${owned}) AS scopeOwned,
      EXISTS (SELECT 1 FROM neo_session_bindings b WHERE b.session_id = s.id OR b.session_id = s.parent_id) AS neoBound
      FROM sessions s WHERE s.id = ? LIMIT 1`)
        .get(sessionId) as SessionInspectionRecord | null) ?? null
    );
  }

  read({
    limit,
    includeArchived,
  }: {
    limit: number;
    includeArchived: boolean;
  }): DaemonInventoryPage[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50)
      throw new Error('Invalid inventory limit');
    return this.db.transaction(() =>
      [SESSION_SOURCE, ...extensionInventorySources()].map(({ kind, table, query, visible }) => {
        if (!schemaTableExists(this.db, table)) return { kind, total: 0, entries: [] };
        const from = `FROM (${query}) WHERE ${includeArchived ? '1 = 1' : visible}`;
        const count = this.db.prepare(`SELECT COUNT(*) AS total ${from}`).get() as {
          total: number;
        };
        const rows = this.db
          .prepare(`SELECT * ${from} ORDER BY updatedAt DESC, id ASC LIMIT ?`)
          .all(limit) as InventoryRow[];
        return { kind, total: count.total, entries: rows.map(entryFromRow) };
      })
    )();
  }
}
