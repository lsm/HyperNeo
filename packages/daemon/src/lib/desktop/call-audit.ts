import { defineDbOp } from '../../storage/db-gateway/db-op.ts';
import {
  McpAuditLogRepository,
  type CreateMcpAuditLogParams,
} from '../../storage/repositories/mcp-audit-log-repository.ts';

export function desktopCallAuditEntry(
  { worker, todo, tool }: { worker: string; todo: string; tool: string },
  reply: {
    bundle_id: string | null;
    class: string | null;
    decision: 'allowed' | 'refused' | 'unknown';
    reason: string | null;
    dispatched: boolean | 'unknown';
  }
): CreateMcpAuditLogParams {
  return {
    sessionId: worker,
    toolName: 'desktop.call',
    paramsSummary: JSON.stringify({
      todo,
      session: worker,
      tool,
      app: reply.bundle_id,
      class: reply.class,
      decision: reply.decision,
      reason: reply.reason,
      dispatched: reply.dispatched,
    }),
  };
}

export const desktopCallAuditWrite = defineDbOp<CreateMcpAuditLogParams, void>({
  name: 'desktop.auditWrite',
  mode: 'write',
  run: (db, entry) => {
    new McpAuditLogRepository(db).createEntry(entry);
  },
});
