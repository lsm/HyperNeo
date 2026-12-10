import type { ImageContent } from '@hyperneo/shared';
import {
  findWorkerReportReceipt,
  type NeoNoteProducerReceipt,
  NeoWakeQueueRepository,
} from '../../../storage/repositories/neo-wake-queue-repository.ts';
import type { JobQueueRepository } from '../../../storage/repositories/job-queue-repository.ts';
import { createMailboxEntry, type MailboxMessage } from '../../mailbox/entry.ts';
import { wrapSessionContent } from '../../messaging/session-envelope.ts';
import { neoDerivedId } from '../derived-id.ts';
import {
  decideNeoAttention,
  NEO_ATTENTION_KINDS,
  type NeoAttentionEvent,
  type NeoAttentionLevel,
  renderNeoAttention,
} from './decide.ts';

export function heldAttention(
  event: NeoAttentionEvent,
  level: NeoAttentionLevel,
  latestOnly: boolean,
  repeats: boolean
) {
  return {
    level,
    kind: event.kind,
    subject: event.subject,
    since: event.reportedAt ?? event.since,
    cardWaitProgress: event.facts.cardWaitProgress === true,
    latestOnly,
    ...(repeats && { repeats }),
  };
}

export function holdNeoWorkerReport(
  jobs: JobQueueRepository,
  event: NeoAttentionEvent,
  input: {
    sessionId: string;
    origin: string;
    sender: string;
    ask?: string;
    incident: string;
    keepConsumed: boolean;
    media: ImageContent[];
    files: NonNullable<NeoNoteProducerReceipt['workerReport']>['files'];
  }
) {
  const { key, receipt } = findWorkerReportReceipt(
    jobs,
    input.sessionId,
    input.incident,
    input.keepConsumed,
    event.since
  );
  if (receipt) return { receipt, urgent: false };
  const known = { covered: false, latestReportAt: null };
  const decision = decideNeoAttention(event, known, event.since, NEO_ATTENTION_KINDS);
  if ('reason' in decision) throw new Error(decision.reason);
  const { level } = decision.value;
  const text = renderNeoAttention(event, NEO_ATTENTION_KINDS);
  const messageId = neoDerivedId(key);
  const content = wrapSessionContent(
    input.media.length ? [{ type: 'text', text: text || 'Worker report' }, ...input.media] : text,
    { sessionId: input.sender, name: null, ask: input.ask }
  ) as MailboxMessage['message']['content'];
  const entry = createMailboxEntry({
    to: { kind: 'session', sessionId: input.sessionId },
    origin: input.origin,
    messageUuid: messageId,
    message: { type: 'user', parent_tool_use_id: null, inputKind: 'task', message: { content } },
  });
  const workerReport = input.files?.length ? { files: input.files } : {};
  const inserted = new NeoWakeQueueRepository(jobs.db).holdOnce(
    entry,
    `${event.kind}:${event.subject.id}`,
    heldAttention(event, level, false, false),
    { key, fingerprint: key, workerReport }
  );
  if (!inserted) throw new Error('Worker report could not be held');
  return {
    receipt: { kind: 'accepted' as const, mailboxId: entry.id, messageId, ...workerReport },
    urgent: level === 1,
  };
}
