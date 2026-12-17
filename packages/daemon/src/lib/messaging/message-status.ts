import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { SendStatus as MessageSendStatus } from '../../storage/repositories/sdk-message-repository.ts';
import { defineOperation } from '../operations/registry.ts';
import { parseRemoteAddress } from '../mailbox/address.ts';

export const MessageStatusInputSchema = z.object({
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
});

const DeliveryState = z.enum([
  'queued',
  'deferred',
  'processing',
  'delivered',
  'failed',
  'unknown',
]);

export const MessageStatusResultSchema = z.object({
  status: DeliveryState,
  reason: z.string().optional(),
});

type MessageStatusInput = z.infer<typeof MessageStatusInputSchema>;
type MessageStatusResult = z.infer<typeof MessageStatusResultSchema>;

export interface MailboxAdmission {
  status: string;
  error: string | null;
}

interface MessageEvidence {
  status: MessageStatusResult['status'];
  reason: string | null;
}

type ReadEvidence = (input: MessageStatusInput) => Promise<MessageEvidence>;

const ROW_STATES: Record<MessageSendStatus, MessageStatusResult['status']> = {
  enqueued: 'queued',
  deferred: 'deferred',
  submitted: 'processing',
  consumed: 'delivered',
  failed: 'failed',
};

export function classifyMessageDelivery(evidence: {
  sendStatus: MessageSendStatus | null;
  admission: MailboxAdmission | null;
}): MessageStatusResult['status'] {
  if (evidence.sendStatus) return ROW_STATES[evidence.sendStatus] ?? 'unknown';
  const admission = evidence.admission;
  if (admission?.status === 'pending' || admission?.status === 'processing') return 'queued';
  return admission?.status === 'dead' ? 'failed' : 'unknown';
}

export function readMessageEvidence(
  sendStatus: MessageSendStatus | null,
  admission: MailboxAdmission | null,
  deliveryError: () => string | null
): MessageEvidence {
  const status = classifyMessageDelivery({ sendStatus, admission });
  if (status !== 'failed') return { status, reason: null };
  const reason = (admission?.status === 'dead' ? admission.error : null) ?? deliveryError();
  return { status, reason };
}

function explainMessageFailure({ status, reason }: MessageEvidence): MessageStatusResult {
  return reason ? { status, reason } : { status };
}

export function requireLocalTarget(
  input: MessageStatusInput
): { value: MessageStatusInput } | { reason: MessageStatusResult } {
  return parseRemoteAddress(input.sessionId) === null
    ? { value: input }
    : {
        reason: {
          status: 'unknown',
          reason:
            'This message went to another daemon, which owns its delivery; call message.status on that daemon with the bare session id',
        },
      };
}

const runMessageStatus = (superpipe({})('message.status') as PipelineAPI)
  .input(['input', 'read'])
  .pipe(requireLocalTarget, 'input', 'result:result')
  .pipe(
    (input: MessageStatusInput, read: ReadEvidence) => read(input),
    ['result', 'read'],
    'evidence'
  )
  .pipe(explainMessageFailure, 'evidence', 'result')
  .endAsync('result') as (
  input: MessageStatusInput,
  read: ReadEvidence
) => Promise<MessageStatusResult>;

export function createMessageStatusOperation(read: ReadEvidence) {
  return defineOperation({
    name: 'message.status',
    description:
      'Read where a message sent with message.send to a session on this daemon is now, by its target sessionId and the messageId from the send receipt: queued, deferred, processing (the target is running a turn on it), delivered (the target consumed it), failed (with the reason, such as an archived target or an expired or erroring delivery) or unknown. Delivered means the target read the message, not that it replied.',
    inputSchema: MessageStatusInputSchema,
    resultSchema: MessageStatusResultSchema,
    policy: { safetyClass: 'read' },
    execute: async (input) => runMessageStatus(input, read),
  });
}
