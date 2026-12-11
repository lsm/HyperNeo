import { defineDbOp } from '../../../../storage/db-gateway/db-op.ts';
import { JobQueueRepository } from '../../../../storage/repositories/job-queue-repository.ts';
import { SDKMessageRepository } from '../../../../storage/repositories/sdk-message-repository.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import type { CodingReminderState } from './pr-reminder.ts';

type Episode = { kind: string; subject: string; neoSessionId: string | null };

const QUEUED = ['pending', 'processing'] as const;

function readCodingReminders(
  db: Database,
  { kind, subject, neoSessionId }: Episode
): CodingReminderState[] {
  const prefix = `neo-note:${kind}:${subject}:`;
  const jobs = new JobQueueRepository(db);
  const messages = new SDKMessageRepository(db);
  const rows = db
    .prepare('SELECT key, receipt FROM message_send_receipts WHERE key >= ? AND key < ?')
    .all(prefix, `${prefix}￿`) as { key: string; receipt: string }[];
  return rows.map(({ key, receipt }): CodingReminderState => {
    const sessionId = key.slice(key.indexOf(':', prefix.length) + 1);
    const round: unknown = JSON.parse(receipt);
    const waiting = { state: 'waiting' } as const;
    const lost = { state: 'lost' } as const;
    if (typeof round !== 'string')
      return sessionId === neoSessionId &&
        jobs.getLatestByPayload('neo_notes', { neoReceipt: key })?.status === 'pending'
        ? waiting
        : lost;
    const sent = messages.getUserDeliveryReceipt(sessionId, round);
    if (sent?.status === 'consumed') return { state: 'got', at: sent.timestamp };
    if (sessionId !== neoSessionId || sent?.status === 'failed') return lost;
    if (sent) return waiting;
    const job = jobs.getLatestByPayload('mailbox', {
      messageUuid: round,
      'to.sessionId': sessionId,
    });
    return job && (QUEUED as readonly string[]).includes(job.status) ? waiting : lost;
  });
}

export const codingReminderStates = defineDbOp({
  name: 'coding.reminder.states',
  mode: 'read',
  run: readCodingReminders,
});
