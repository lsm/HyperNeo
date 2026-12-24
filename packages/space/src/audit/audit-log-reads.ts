import type { Database as BunDatabase } from '../../../daemon/src/storage/sqlite-compat.ts';
import type { McpAuditLogEntry } from '../../../daemon/src/storage/repositories/mcp-audit-log-repository.ts';

export class McpAuditLogReads {
  constructor(private db: BunDatabase) {}

  listBySpace(spaceId: string, limit = 100, offset = 0): McpAuditLogEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mcp_audit_log WHERE space_id = ? ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`
      )
      .all(spaceId, limit, offset) as Record<string, unknown>[];
    return rows.map((r) => this.rowToEntry(r));
  }

  listByTask(taskId: string, limit = 100, offset = 0): McpAuditLogEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mcp_audit_log WHERE task_id = ? ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`
      )
      .all(taskId, limit, offset) as Record<string, unknown>[];
    return rows.map((r) => this.rowToEntry(r));
  }

  listByTaskAndSpace(taskId: string, spaceId: string, limit = 100, offset = 0): McpAuditLogEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mcp_audit_log WHERE task_id = ? AND space_id = ? ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`
      )
      .all(taskId, spaceId, limit, offset) as Record<string, unknown>[];
    return rows.map((r) => this.rowToEntry(r));
  }

  listBySession(sessionId: string, limit = 100, offset = 0): McpAuditLogEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mcp_audit_log WHERE session_id = ? ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`
      )
      .all(sessionId, limit, offset) as Record<string, unknown>[];
    return rows.map((r) => this.rowToEntry(r));
  }

  listBySessionAndSpace(
    sessionId: string,
    spaceId: string,
    limit = 100,
    offset = 0
  ): McpAuditLogEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mcp_audit_log WHERE session_id = ? AND space_id = ? ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`
      )
      .all(sessionId, spaceId, limit, offset) as Record<string, unknown>[];
    return rows.map((r) => this.rowToEntry(r));
  }

  countBySpace(spaceId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as count FROM mcp_audit_log WHERE space_id = ?`)
      .get(spaceId) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  countByTask(taskId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as count FROM mcp_audit_log WHERE task_id = ?`)
      .get(taskId) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  countByTaskAndSpace(taskId: string, spaceId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as count FROM mcp_audit_log WHERE task_id = ? AND space_id = ?`)
      .get(taskId, spaceId) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  countBySession(sessionId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as count FROM mcp_audit_log WHERE session_id = ?`)
      .get(sessionId) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  countBySessionAndSpace(sessionId: string, spaceId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as count FROM mcp_audit_log WHERE session_id = ? AND space_id = ?`)
      .get(sessionId, spaceId) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  private rowToEntry(row: Record<string, unknown>): McpAuditLogEntry {
    return {
      id: row.id as string,
      timestamp: row.timestamp as number,
      agentName: (row.agent_name as string | null) ?? null,
      sessionId: (row.session_id as string | null) ?? null,
      toolName: row.tool_name as string,
      paramsSummary: (row.params_summary as string | null) ?? null,
      spaceId: (row.space_id as string | null) ?? null,
      taskId: (row.task_id as string | null) ?? null,
      workflowRunId: (row.workflow_run_id as string | null) ?? null,
    };
  }
}
