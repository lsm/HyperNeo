import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import { JobQueueRepository } from './job-queue-repository.ts';
import { SDKMessageRepository } from './sdk-message-repository.ts';
import type { MailboxEntry } from '../../lib/mailbox/entry.ts';
import { decodeUlidTimestamp } from '../../lib/mailbox/ulid.ts';
import type { SendMessageResultSchema } from '../../lib/messaging/message-send.ts';
import type { z } from 'zod';
import { createHash } from 'node:crypto';
import type { HeldNeoAttention } from '../../lib/neo/attention/round-plan.ts';
import { canonicalJson, PromptContentConflictError } from '../../lib/agent/prompt-comparison.ts';
import { sessionUnavailable } from '../../lib/session-resolution/session-lookup.ts';
import { SessionRepository } from './session-repository.ts';
import {
  SessionScheduleRepository,
  type ScheduledWakeAdmission,
} from './session-schedule-repository.ts';

const LANE = 'neo_notes';
const RECEIPT = 'neo-note:';

type AcceptedSessionSend = Extract<z.infer<typeof SendMessageResultSchema>, { kind: 'accepted' }>;

export type NeoNoteProducerReceipt = {
  key: string;
  fingerprint: string;
  workerReport?: Pick<AcceptedSessionSend, 'files'>;
};

type WorkerReceipt = AcceptedSessionSend & { roundMessageId?: string | null };

export function findWorkerReportReceipt(
  jobs: JobQueueRepository,
  sessionId: string,
  incident: string,
  keepConsumed: boolean,
  now: number
) {
  const sdk = new SDKMessageRepository(jobs.db);
  let key = `worker-question:${incident}`;
  for (;;) {
    const prior = jobs.submissionReceipt<WorkerReceipt>(key, key);
    if (!prior) return { key, receipt: null };
    const { roundMessageId, ...receipt } = prior;
    const recent = keepConsumed || now - decodeUlidTimestamp(receipt.mailboxId) < 10 * 60_000;
    if (roundMessageId === null) {
      if (recent) return { key, receipt };
    } else {
      const status = sdk.getUserSendStatus(sessionId, roundMessageId ?? receipt.messageId);
      const job = jobs.getLatestByPayload(
        'mailbox',
        roundMessageId
          ? { messageUuid: roundMessageId, 'to.sessionId': sessionId }
          : { id: receipt.mailboxId }
      );
      const queued = job
        ? ['pending', 'processing', 'completed'].includes(job.status)
        : roundMessageId === undefined &&
          jobs.getLatestByPayload(LANE, { id: receipt.mailboxId, 'to.sessionId': sessionId })
            ?.status === 'pending';
      if (status === 'consumed' ? recent : status !== 'failed' && queued) return { key, receipt };
    }
    key = `worker-question:${incident}:${receipt.mailboxId}`;
  }
}

export type HeldAttention = Pick<
  HeldNeoAttention,
  | 'kind'
  | 'subject'
  | 'since'
  | 'level'
  | 'cardWaitProgress'
  | 'repeats'
  | 'preserveText'
  | 'handed'
> & {
  latestOnly: boolean;
  heldAt?: number;
};

export const heldNeoVersion = (payload: unknown) =>
  createHash('sha256').update(canonicalJson(payload)).digest('hex');

export function readHeldNeoNotes(db: Database, sessionId: string, legacyOnly = false) {
  return new JobQueueRepository(db)
    .listActiveByPayload(LANE, { 'to.sessionId': sessionId }, ['pending'])
    .filter(({ payload }) => !legacyOnly || !payload.neoAttention)
    .map((job) => {
      const { neoAttention, neoProducerReceipt, id, messageUuid, message } =
        job.payload as unknown as MailboxEntry & {
          neoAttention?: HeldAttention;
          neoProducerReceipt?: NeoNoteProducerReceipt;
        };
      const noteId = messageUuid ?? id;
      const attention = neoAttention ?? {
        kind: 'legacy.note',
        subject: { type: 'message', id: noteId },
        since: job.createdAt,
        level: 2 as const,
      };
      const body = message.message.content;
      const text =
        typeof body === 'string'
          ? body
          : body.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n') ||
            'Worker report';
      const details: NonNullable<HeldNeoAttention['details']> =
        typeof body === 'string' ? [] : body.filter((block) => block.type === 'image');
      const files = neoProducerReceipt?.workerReport?.files;
      if (files?.length)
        details.unshift({ type: 'text', text: JSON.stringify({ handoffFiles: files }) });
      return {
        ...attention,
        id: noteId,
        text,
        ...(details.length && { details }),
        ...(!neoAttention && { preserveText: true }),
        ...(neoProducerReceipt?.workerReport && { workerReport: true }),
        version: { jobId: job.id, payloadHash: heldNeoVersion(job.payload) },
        heldAt: neoAttention?.heldAt ?? job.createdAt,
      };
    });
}

export const neoNoteBatches = (
  db: Database,
  subject: string
): { sessionId: string; batchUuid: string }[] => {
  const prefix = `${RECEIPT}${subject}:`;
  return (
    db
      .prepare('SELECT key, receipt FROM message_send_receipts WHERE key >= ? AND key < ?')
      .all(prefix, `${prefix}\uffff`) as { key: string; receipt: string }[]
  ).flatMap((row) => {
    const batchUuid: unknown = JSON.parse(row.receipt);
    return typeof batchUuid === 'string'
      ? [{ sessionId: row.key.slice(row.key.indexOf(':', prefix.length) + 1), batchUuid }]
      : [];
  });
};

export class NeoWakeQueueRepository {
  constructor(
    private readonly db: Database,
    private readonly changes?: Pick<ReactiveDatabase, 'notifyChange'>
  ) {}

  holdScheduled(
    entry: MailboxEntry,
    subject: string,
    attention: HeldAttention,
    wake: ScheduledWakeAdmission
  ): ScheduledHoldResult {
    return holdScheduledWake(this.db, this.changes, entry, subject, attention, wake);
  }

  pendingDelivery(sessionId: string, messageUuid: string) {
    return (
      new JobQueueRepository(this.db).listActiveByPayload(
        LANE,
        { 'to.sessionId': sessionId, messageUuid },
        ['pending']
      )[0] ?? null
    );
  }

  hold(
    entry: MailboxEntry,
    receipt?: string,
    attention?: HeldAttention,
    producer?: NeoNoteProducerReceipt
  ): boolean {
    const previous = new JobQueueRepository(this.db).getLatestByPayload(LANE, {
      'to.sessionId': entry.to.kind === 'session' ? entry.to.sessionId : '',
      messageUuid: entry.messageUuid ?? entry.id,
    });
    if (
      previous &&
      canonicalJson((previous.payload as unknown as MailboxEntry).message.message.content) !==
        canonicalJson(entry.message.message.content)
    )
      throw new PromptContentConflictError('queued report already exists with different content');
    return !!new JobQueueRepository(this.db).enqueueUniquePending({
      queue: LANE,
      payload: {
        ...entry,
        ...(receipt && { neoReceipt: receipt }),
        ...(attention && { neoAttention: attention }),
        ...(producer && { neoProducerReceipt: producer }),
      },
      createdAt: decodeUlidTimestamp(entry.id),
      matchPayload: {
        'to.sessionId': entry.to.kind === 'session' ? entry.to.sessionId : '',
        messageUuid: entry.messageUuid ?? entry.id,
      },
      activeStatuses: ['pending', 'completed'],
    });
  }

  holdOnce(
    entry: MailboxEntry,
    subject: string,
    attention?: HeldAttention,
    producer?: NeoNoteProducerReceipt,
    legacySessionId?: string
  ): boolean {
    const sessionId = entry.to.kind === 'session' ? entry.to.sessionId : '';
    const receipt = `${RECEIPT}${subject}:${entry.messageUuid ?? entry.id}:${sessionId}`;
    const jobs = new JobQueueRepository(this.db);
    let inserted = false;
    jobs.commitSubmissionReceipt<true | string>(receipt, 'v1', () => {
      if (producer && jobs.submissionReceipt(producer.key, producer.fingerprint)) return true;
      const uuid = entry.messageUuid;
      if (
        legacySessionId &&
        uuid &&
        (new SDKMessageRepository(this.db).findMessageIdByUuid(legacySessionId, uuid) ||
          jobs.listActiveByPayload('mailbox', {
            'to.sessionId': legacySessionId,
            messageUuid: uuid,
          }).length)
      )
        return true;
      const superseded: string[] = [];
      if (attention?.latestOnly) {
        const match = {
          'to.sessionId': sessionId,
          'neoAttention.kind': attention.kind,
          'neoAttention.subject.type': attention.subject.type,
          'neoAttention.subject.id': attention.subject.id,
          'neoAttention.latestOnly': true,
        };
        const latest = jobs.getLatestByPayload(LANE, match)?.payload.neoAttention as
          | HeldAttention
          | undefined;
        if (latest && latest.since > attention.since) return true;
        let heldAt = decodeUlidTimestamp(entry.id);
        for (const job of jobs.listActiveByPayload(LANE, match, ['pending'])) {
          const prior = job.payload.neoAttention as HeldAttention;
          if (prior.handed) continue;
          superseded.push(job.id);
          heldAt = Math.min(heldAt, prior.heldAt ?? job.createdAt);
        }
        if (superseded.length) attention = { ...attention, heldAt };
      }
      inserted = this.hold(entry, receipt, attention, producer);
      if (inserted) {
        if (producer?.workerReport)
          jobs.recordSubmissionReceipt<AcceptedSessionSend>(producer.key, producer.fingerprint, {
            kind: 'accepted',
            mailboxId: entry.id,
            messageId: entry.messageUuid ?? entry.id,
            ...producer.workerReport,
          });
        for (const id of superseded) jobs.deleteJob(id);
      }
      return true;
    });
    return inserted;
  }

  prepare(entry: MailboxEntry, wake: boolean): MailboxEntry | null {
    if (entry.to.kind !== 'session' || wake) return entry;
    this.hold({ ...entry, messageUuid: entry.messageUuid ?? entry.id });
    return null;
  }
}

type ScheduledHoldResult = 'target_gone' | 'duplicate' | 'held';

function readScheduledTarget(db: Database, entry: MailboxEntry, wake: ScheduledWakeAdmission) {
  if (entry.to.kind !== 'session' || !entry.messageUuid)
    throw new Error('Scheduled wake requires a session and message identity');
  const { sessionId } = entry.to;
  const session = new SessionRepository(db).getSession(sessionId);
  const schedule = new SessionScheduleRepository(db).get(wake.metadata.scheduleId);
  if (
    !session ||
    sessionUnavailable(session.status) ||
    schedule?.status !== 'active' ||
    schedule.pendingJobId !== wake.pendingJobId
  )
    return { reason: 'target_gone' as const };
  return { value: { sessionId, messageId: entry.messageUuid } };
}

function recordScheduledHold(
  db: Database,
  changes: Pick<ReactiveDatabase, 'notifyChange'> | undefined,
  target: { sessionId: string; messageId: string },
  wake: ScheduledWakeAdmission
) {
  const schedules = new SessionScheduleRepository(db, changes);
  if (!schedules.recordWake(target.sessionId, target.messageId, wake.metadata, wake.firedAt))
    return { reason: 'duplicate' as const };
  if (!schedules.applyWakeNoteUpdate(wake.metadata.scheduleId, wake.update))
    throw new Error('Schedule changed before the wake was held');
  return { value: 'held' as const };
}

function holdScheduledOccurrence(
  db: Database,
  entry: MailboxEntry,
  subject: string,
  attention: HeldAttention
): ScheduledHoldResult {
  if (!new NeoWakeQueueRepository(db).holdOnce(entry, subject, attention))
    throw new Error('Scheduled occurrence could not be held');
  return 'held';
}

const holdScheduledWake = (superpipe({})('neo.attention.holdScheduled') as PipelineAPI)
  .input(['db', 'changes', 'entry', 'subject', 'attention', 'wake'])
  .pipe(readScheduledTarget, ['db', 'entry', 'wake'], 'result:target')
  .pipe(recordScheduledHold, ['db', 'changes', 'target', 'wake'], 'result:outcome')
  .pipe(holdScheduledOccurrence, ['db', 'entry', 'subject', 'attention'], 'outcome')
  .end('outcome') as (
  db: Database,
  changes: Pick<ReactiveDatabase, 'notifyChange'> | undefined,
  entry: MailboxEntry,
  subject: string,
  attention: HeldAttention,
  wake: ScheduledWakeAdmission
) => ScheduledHoldResult;

export const neoWakeQueueWrite = defineRepositoryOp(
  'neo.wake-queue.write',
  'write',
  NeoWakeQueueRepository,
  ['hold', 'holdOnce', 'holdScheduled']
);
