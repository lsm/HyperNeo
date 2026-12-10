import type { WorkRef } from '../drivers/types.ts';
import { parseRemoteAddress } from '../mailbox/address.ts';
import type { NeoRequestReply } from './request-todo.ts';
import { sessionWorkerRef } from './worker-identity.ts';

export function planRequestReplyRoute(
  reply: NeoRequestReply,
  hasLocalSession: boolean
):
  | { verb: 'work.send'; ref: WorkRef; input: Record<string, unknown> }
  | { verb: 'message.send'; input: Record<string, unknown> } {
  const remote = parseRemoteAddress(reply.to);
  const ref = sessionWorkerRef(remote?.sessionId ?? reply.to, false);
  const idempotencyKey = reply.key ?? `neo-request-reply:${reply.todoId}`;
  if (
    ref.id &&
    (ref.adapter === 'claude-code' || ref.adapter === 'claude-desktop') &&
    (remote || !hasLocalSession)
  ) {
    const workRef = remote ? { ...ref, daemon: remote.daemonId } : ref;
    return {
      verb: 'work.send',
      ref: workRef,
      input: { ref: workRef, notice: true, message: reply.text, idempotencyKey },
    };
  }
  return {
    verb: 'message.send',
    input: {
      sessionId: reply.to,
      idempotencyKey,
      ...((remote?.sessionId ?? reply.to).startsWith('neo:') ? { kind: 'done' } : {}),
      message: { type: 'user', message: { content: reply.text }, parent_tool_use_id: null },
    },
  };
}
