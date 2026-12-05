import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { defineDbOp } from '../../storage/db-gateway/db-op.ts';
import {
  McpAuditLogRepository,
  type CreateMcpAuditLogParams,
} from '../../storage/repositories/mcp-audit-log-repository.ts';
import { type DesktopDispatchReply, dispatchDesktopCall } from './host-dispatch.ts';

type Reply = z.infer<typeof DesktopDispatchReply>;
type Request = Parameters<typeof dispatchDesktopCall>[1];
type AuditTarget = Pick<Reply, 'bundle_id' | 'class'>;
type AuditOutcome =
  | Pick<Reply, 'decision' | 'reason' | 'dispatched'>
  | {
      decision: 'unknown';
      reason: 'desktop_host_error';
      dispatched: 'unknown';
      error: string;
    };

function desktopCallAuditEntry(
  { worker, todo, tool, callId }: Request,
  outcome: AuditOutcome,
  target: AuditTarget
): CreateMcpAuditLogParams {
  return {
    sessionId: worker,
    toolName: 'desktop.call',
    paramsSummary: JSON.stringify({
      todo,
      session: worker,
      tool,
      callId,
      app: target.bundle_id,
      class: target.class,
      decision: outcome.decision,
      reason: outcome.reason,
      dispatched: outcome.dispatched,
      error: 'error' in outcome ? outcome.error : undefined,
    }),
  };
}

const SECRET_SHAPE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[a-z]-[A-Za-z0-9-]{12,}|AKIA[A-Z0-9]{16})\b/;

function redactDesktopResult(reply: Reply): Reply {
  const text = reply.content?.some(
    (block) =>
      block.type === 'text' && typeof block.text === 'string' && SECRET_SHAPE.test(block.text)
  );
  if (!text && !SECRET_SHAPE.test(JSON.stringify(reply.structuredContent ?? null))) return reply;
  return {
    ...reply,
    content: [
      { type: 'text', text: 'Desktop observation redacted because it contains a possible secret.' },
    ],
    structuredContent: undefined,
  };
}

export async function dispatchAuditedDesktopCall(
  dataDir: string,
  input: Omit<Request, 'callId'>,
  recordAudit: (entry: CreateMcpAuditLogParams) => void | Promise<void>,
  fallback: AuditTarget = { bundle_id: null, class: null }
): Promise<Reply> {
  const request = { ...input, callId: randomUUID() };
  const reply = await dispatchDesktopCall(dataDir, request).catch(async (error: Error) => {
    const outcome = {
      decision: 'unknown',
      reason: 'desktop_host_error',
      dispatched: 'unknown',
      error: (error as NodeJS.ErrnoException).code ?? error.message,
    } as const;
    await recordAudit(desktopCallAuditEntry(request, outcome, fallback));
    throw error;
  });
  await recordAudit(
    desktopCallAuditEntry(request, reply, {
      bundle_id: reply.bundle_id ?? fallback.bundle_id,
      class: reply.class ?? fallback.class,
    })
  );
  return redactDesktopResult(reply);
}

export const desktopCallAuditWrite = defineDbOp<CreateMcpAuditLogParams, void>({
  name: 'desktop.auditWrite',
  mode: 'write',
  run: (db, entry) => {
    new McpAuditLogRepository(db).createEntry(entry);
  },
});
