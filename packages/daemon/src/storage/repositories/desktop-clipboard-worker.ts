import { ClipboardChange, provesClipboardCopy } from '../../lib/desktop/clipboard-evidence.ts';
import { desktopApps, todoWorkerReportRow } from '../../lib/desktop/opt-in.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { McpAuditLogRepository, type CreateMcpAuditLogParams } from './mcp-audit-log-repository.ts';

class DesktopClipboardRepository {
  constructor(private readonly db: Database) {}

  evidence(worker: string, recipient: string) {
    const target = todoWorkerReportRow(this.db, worker);
    if (!target || target.ownerSession !== recipient) return { attempts: [] };
    const task = desktopApps(target).length
      ? (this.db
          .prepare('SELECT title, instruction, done_when AS doneWhen FROM neo_todos WHERE id = ?')
          .get(target.id) as { title: string; instruction: string | null; doneWhen: string | null })
      : undefined;
    const rows = this.db
      .prepare(
        `SELECT params_summary->>'$.copyStep' AS step,
                params_summary->'$.clipboard' AS clipboard
         FROM mcp_audit_log
         WHERE session_id = ? AND tool_name = 'desktop.call' AND json_valid(params_summary)
           AND params_summary->>'$.todo' = ?
           AND (params_summary->>'$.copyStep' IS NOT NULL OR params_summary->'$.clipboard' IS NOT NULL)
         ORDER BY rowid DESC`
      )
      .all(worker, target.id) as { step: string | null; clipboard: string | null }[];
    const attempts = rows.map(({ step, clipboard }) => ({
      step,
      changed: Number(
        provesClipboardCopy(
          ClipboardChange.safeParse(JSON.parse(clipboard ?? 'null')).data ?? 'unverifiable'
        )
      ),
    }));
    return { task, attempts };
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
