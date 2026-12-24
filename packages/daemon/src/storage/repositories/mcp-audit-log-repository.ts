import type { Database as BunDatabase } from '../sqlite-compat.ts';
import { generateUUID } from '@hyperneo/shared';

export interface McpAuditLogEntry {
  id: string;
  timestamp: number;
  agentName: string | null;
  sessionId: string | null;
  toolName: string;
  paramsSummary: string | null;
  spaceId: string | null;
  taskId: string | null;
  workflowRunId: string | null;
}

export interface CreateMcpAuditLogParams {
  agentName?: string | null;
  sessionId?: string | null;
  toolName: string;
  paramsSummary?: string | null;
  spaceId?: string | null;
  taskId?: string | null;
  workflowRunId?: string | null;
}

export class McpAuditLogRepository {
  constructor(private db: BunDatabase) {}

  createEntry(params: CreateMcpAuditLogParams, desktopCallId?: string): McpAuditLogEntry {
    const id = desktopCallId ?? generateUUID();
    const row = this.db
      .prepare(
        `INSERT INTO mcp_audit_log (id, timestamp, agent_name, session_id, tool_name, params_summary, space_id, task_id, workflow_run_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET timestamp = excluded.timestamp,
           params_summary = excluded.params_summary, agent_name = excluded.agent_name,
           space_id = excluded.space_id, task_id = excluded.task_id, workflow_run_id = excluded.workflow_run_id
         WHERE ? AND mcp_audit_log.tool_name = 'desktop.call' AND excluded.tool_name = 'desktop.call'
           AND mcp_audit_log.session_id = excluded.session_id
         RETURNING timestamp`
      )
      .get(
        id,
        Date.now(),
        params.agentName ?? null,
        params.sessionId ?? null,
        params.toolName,
        params.paramsSummary ?? null,
        params.spaceId ?? null,
        params.taskId ?? null,
        params.workflowRunId ?? null,
        Number(desktopCallId !== undefined)
      ) as { timestamp: number } | undefined;
    if (!row) throw new Error('Audit entry ID is already in use');

    return {
      id,
      timestamp: row.timestamp,
      agentName: params.agentName ?? null,
      sessionId: params.sessionId ?? null,
      toolName: params.toolName,
      paramsSummary: params.paramsSummary ?? null,
      spaceId: params.spaceId ?? null,
      taskId: params.taskId ?? null,
      workflowRunId: params.workflowRunId ?? null,
    };
  }
}
