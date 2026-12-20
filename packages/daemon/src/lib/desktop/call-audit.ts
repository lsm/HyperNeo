import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineDbOp } from '../../storage/db-gateway/db-op.ts';
import {
  McpAuditLogRepository,
  type CreateMcpAuditLogParams,
} from '../../storage/repositories/mcp-audit-log-repository.ts';
import { Logger } from '../logger.ts';
import { readDesktopAppBuild } from './app-build.ts';
import { type DesktopDispatchReply, dispatchDesktopCall } from './host-dispatch.ts';
import {
  ClipboardStatus,
  CopyStep,
  observesClipboard,
  provesClipboardCopy,
} from './clipboard-evidence.ts';

type Reply = z.infer<typeof DesktopDispatchReply>;
type Request = Parameters<typeof dispatchDesktopCall>[1];
type AuditTarget = Pick<Reply, 'bundle_id' | 'class'>;
const ClipboardSaved = z.object({ byte_length: z.number().int().positive() });
type AuditOutcome =
  | (Pick<Reply, 'decision' | 'reason' | 'dispatched' | 'clipboard' | 'commitment'> & {
      cleared?: z.infer<typeof ClipboardStatus>;
      saved?: z.infer<typeof ClipboardSaved>;
    })
  | {
      decision: 'unknown';
      reason: 'desktop_host_error' | 'copy_pending';
      dispatched: 'unknown';
      error?: string;
    };

function desktopCallAuditEntry(
  { worker, todo, tool, callId, approvedCard, effect, cardKind }: Request,
  outcome: AuditOutcome,
  target: AuditTarget,
  copyStep: string | undefined
): CreateMcpAuditLogParams {
  return {
    sessionId: worker,
    toolName: 'desktop.call',
    paramsSummary: JSON.stringify({
      todo,
      session: worker,
      tool,
      callId,
      approvedCard,
      effect,
      cardKind,
      commitment: 'commitment' in outcome ? outcome.commitment : undefined,
      app: target.bundle_id,
      class: target.class,
      decision: outcome.decision,
      reason: outcome.reason,
      dispatched: outcome.dispatched,
      copyStep,
      clipboard: observesClipboard(tool) && 'clipboard' in outcome ? outcome.clipboard : undefined,
      cleared: 'cleared' in outcome ? outcome.cleared : undefined,
      saved: 'saved' in outcome ? outcome.saved : undefined,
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

const logger = new Logger('desktop-call-audit');

export type DesktopQueued = (todoId: string, occupied: number) => Promise<void>;

export type PaymentSeenWrite = { matter: string; bundles: string[] };
export type DesktopPayment = {
  matter: string;
  seen: string[];
  record: (write: PaymentSeenWrite) => Promise<unknown>;
};

export async function dispatchAuditedDesktopCall(
  dataDir: string,
  {
    onQueued,
    payment,
    effect,
    taskGrant,
    ...input
  }: Omit<Request, 'callId'> & { onQueued?: DesktopQueued; payment?: DesktopPayment },
  recordAudit: (entry: CreateMcpAuditLogParams, copyId?: string) => void | Promise<void>,
  fallback: AuditTarget = { bundle_id: null, class: null }
): Promise<Reply> {
  const build = (payment || effect || taskGrant) && (await readDesktopAppBuild(dataDir));
  const looks = build?.features.includes('paymentSeen') ? payment : undefined;
  const gated = build?.features.includes('commitmentGate');
  const watched = looks ?? (build === null ? payment : undefined);
  const request = {
    ...input,
    callId: randomUUID(),
    ...(looks && { matter: looks.matter, paymentSeen: looks.seen }),
    ...(gated && { effect }),
    ...(taskGrant && build?.features.includes('taskGrant') && { taskGrant }),
  };
  const observe = async (reported: (string | null)[]) => {
    const bundles = reported.filter((bundle) => bundle !== null);
    if (watched && bundles.length)
      await watched
        .record({ matter: watched.matter, bundles })
        .catch((error) => logger.warn('Could not record a payment method sighting', error));
  };
  const copyStep = CopyStep.safeParse(input.arguments.copy_step).data;
  const record = (outcome: AuditOutcome, target: AuditTarget = fallback) =>
    recordAudit(
      desktopCallAuditEntry(request, outcome, target, copyStep),
      copyStep ? request.callId : undefined
    );
  if (copyStep) {
    await record({ decision: 'unknown', reason: 'copy_pending', dispatched: 'unknown' });
  }
  const reply = await dispatchDesktopCall(dataDir, request).catch(async (error: Error) => {
    const outcome = {
      decision: 'unknown',
      reason: 'desktop_host_error',
      dispatched: 'unknown',
      error: (error as NodeJS.ErrnoException).code ?? error.message,
    } as const;
    await record(outcome);
    if ((error as { reachedHost?: boolean }).reachedHost)
      await observe(fallback.bundle_id ? [fallback.bundle_id] : input.apps);
    throw error;
  });
  await observe(looks && !reply.payment_seen ? [] : [reply.bundle_id]);
  if (reply.reason === 'desktop_queued' && !reply.dispatched && reply.occupied)
    await onQueued?.(input.todo, reply.occupied);
  if (input.tool === 'bring_to_front' && reply.reason === 'tool_not_allowed') {
    reply.reason = 'bring_to_front_unavailable';
    reply.content = undefined;
    reply.structuredContent = undefined;
  }
  const clipboardTool = observesClipboard(input.tool);
  const completed =
    clipboardTool && reply.decision === 'allowed' && reply.reason === null && reply.dispatched;
  if (clipboardTool) {
    reply.clipboard = completed ? (reply.clipboard ?? 'unverifiable') : 'unverifiable';
    reply.clipboard_changed = copyStep ? provesClipboardCopy(reply.clipboard) : undefined;
  }
  const notice = reply.decision === 'refused' ? reply.content : undefined;
  const target = {
    bundle_id: reply.bundle_id ?? fallback.bundle_id,
    class: reply.class ?? fallback.class,
  };
  if (request.tool === 'clipboard_save') {
    const saved =
      reply.decision === 'allowed' && reply.dispatched && !reply.reason
        ? ClipboardSaved.safeParse(reply.structuredContent).data
        : undefined;
    const reason = saved
      ? null
      : ((reply.reason === 'tool_not_allowed' ? null : reply.reason) ?? 'unverifiable');
    await record({ ...reply, reason, saved }, target);
    return {
      ...reply,
      reason,
      content: notice,
      clipboard: undefined,
      clipboard_changed: undefined,
      structuredContent: saved,
    };
  }
  if (request.tool === 'clipboard_status' || request.tool === 'clipboard_clear') {
    const status = ClipboardStatus.safeParse(reply.structuredContent);
    const clearing = request.tool === 'clipboard_clear';
    const cleared =
      clearing &&
      reply.decision === 'allowed' &&
      reply.dispatched &&
      !reply.reason &&
      status.data?.type === null &&
      status.data.byte_length === null
        ? status.data
        : undefined;
    const reason = clearing
      ? ((reply.reason === 'tool_not_allowed' ? 'unverifiable' : reply.reason) ??
        (cleared ? null : 'unverifiable'))
      : (reply.reason ?? (status.success ? null : 'clipboard_unavailable'));
    await record({ ...reply, reason, cleared }, target);
    return {
      ...reply,
      reason,
      content: notice,
      structuredContent: reason ? undefined : status.data,
    };
  }
  await record(reply, target);
  return redactDesktopResult(reply);
}

export const desktopCallAuditWrite = defineDbOp<CreateMcpAuditLogParams, void>({
  name: 'desktop.auditWrite',
  mode: 'write',
  run: (db, entry) => {
    new McpAuditLogRepository(db).createEntry(entry);
  },
});
