import type { CopyAttempt } from '../../lib/desktop/clipboard-evidence.ts';
import { todoWorkerReportTarget } from '../../lib/desktop/opt-in.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { McpAuditLogRepository, type CreateMcpAuditLogParams } from './mcp-audit-log-repository.ts';

class DesktopClipboardRepository {
  constructor(private readonly db: Database) {}

  evidence(worker: string, recipient: string) {
    const target = todoWorkerReportTarget(this.db, worker);
    if (!target || target.to !== recipient) return [];
    return this.db
      .prepare(
        `SELECT params_summary->>'$.copyStep' AS step,
                params_summary->>'$.clipboardChanged' AS changed
         FROM mcp_audit_log
         WHERE session_id = ? AND tool_name = 'desktop.call' AND json_valid(params_summary)
           AND params_summary->>'$.todo' = ? AND params_summary->>'$.copyStep' IS NOT NULL
         ORDER BY rowid DESC`
      )
      .all(worker, target.todoId) as CopyAttempt[];
  }

  record(entry: CreateMcpAuditLogParams, id: string) {
    new McpAuditLogRepository(this.db).createEntry(entry, id);
  }
}

export const desktopClipboardReads = defineRepositoryOp(
  'desktop.clipboard.read',
  'read',
  DesktopClipboardRepository,
  ['evidence']
);
export const desktopClipboardWrites = defineRepositoryOp(
  'desktop.clipboard.write',
  'write',
  DesktopClipboardRepository,
  ['record']
);
