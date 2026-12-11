import superpipe, { type PipelineAPI } from 'superpipe';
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

type Adrift = { repo: string; number: number; adriftSince: number | null };

const markAdrift = (superpipe({})('coding.pr.mark-adrift') as PipelineAPI)
  .input(['db', 'input'])
  .pipe(
    (db: Database, { repo, number, adriftSince }: Adrift) => {
      db.prepare(
        'UPDATE pack_coding_pr_ledger SET adrift_since = ? WHERE repo = ? AND number = ?'
      ).run(adriftSince, repo, number);
      return true;
    },
    ['db', 'input'],
    'done'
  )
  .end('done') as (db: Database, input: Adrift) => boolean;

export const codingMarkAdrift = defineDbOp<Adrift, boolean>({
  name: 'coding.pr.markAdrift',
  mode: 'write',
  run: (db, input) => markAdrift(db, input),
});

type Retire = { kind: string; subjects: readonly string[] };

const retireReminders = (superpipe({})('coding.reminder.retire') as PipelineAPI)
  .input(['db', 'input'])
  .pipe(
    (db: Database, { kind, subjects }: Retire) => {
      const jobs = new JobQueueRepository(db);
      let retired = 0;
      for (const subject of subjects) {
        const prefix = `neo-note:${kind}:${subject}:`;
        const keys = db
          .prepare('SELECT key FROM message_send_receipts WHERE key >= ? AND key < ?')
          .all(prefix, `${prefix}\uffff`) as { key: string }[];
        for (const { key } of keys) {
          const held = jobs.getLatestByPayload('neo_notes', { neoReceipt: key });
          if (held?.status === 'pending' && jobs.deleteJob(held.id)) retired += 1;
        }
      }
      return retired;
    },
    ['db', 'input'],
    'retired'
  )
  .end('retired') as (db: Database, input: Retire) => number;

export const codingRetireReminders = defineDbOp<Retire, number>({
  name: 'coding.reminder.retire',
  mode: 'write',
  run: (db, input) => retireReminders(db, input),
});
