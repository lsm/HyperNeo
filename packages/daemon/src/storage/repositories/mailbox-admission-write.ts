import superpipe, { type PipelineAPI } from 'superpipe';
import { sessionUnavailable } from '../../lib/session-resolution/session-lookup.ts';
import { SessionRepository } from './session-repository.ts';
import {
  SessionScheduleRepository,
  type ScheduleWakeMetadata,
  type ScheduleWakeNoteUpdate,
} from './session-schedule-repository.ts';
import { SDKMessageRepository } from './sdk-message-repository.ts';
import { enqueueMailboxEntry } from '../../lib/mailbox/enqueue.ts';
import type { MailboxEntry } from '../../lib/mailbox/entry.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import type { Database } from '../sqlite-compat.ts';
import { JobQueueRepository } from './job-queue-repository.ts';

type WakeResult = 'target_gone' | 'duplicate' | 'enqueued';

type Changes = Pick<ReactiveDatabase, 'notifyChange'> | undefined;

function recordScheduledWake(
  db: Database,
  changes: Changes,
  entry: MailboxEntry,
  metadata: ScheduleWakeMetadata,
  update?: ScheduleWakeNoteUpdate
): WakeResult {
  if (entry.to.kind !== 'session' || !entry.messageUuid)
    throw new Error('Scheduled wake requires a session and message identity');
  const sessionId = entry.to.sessionId;
  const session = new SessionRepository(db).getSession(sessionId);
  if (!session || sessionUnavailable(session.status)) return 'target_gone';
  const queue = new JobQueueRepository(db);
  if (
    new SDKMessageRepository(db).findMessageIdByUuid(sessionId, entry.messageUuid) ||
    queue.listActiveByPayload('mailbox', {
      'to.sessionId': sessionId,
      messageUuid: entry.messageUuid,
    }).length
  )
    return 'duplicate';
  const schedules = new SessionScheduleRepository(db, changes);
  if (!schedules.applyWakeNoteUpdate(metadata.scheduleId, update)) return 'target_gone';
  schedules.recordWake(sessionId, entry.messageUuid, metadata, Date.now());
  const sent = enqueueMailboxEntry(queue, entry);
  if (sent.kind === 'rejected') throw new Error(sent.reason);
  return 'enqueued';
}

const enqueueScheduled = (superpipe({})('mailbox.enqueueScheduled') as PipelineAPI)
  .input(['db', 'changes', 'entry', 'metadata', 'update'])
  .pipe(recordScheduledWake, ['db', 'changes', 'entry', 'metadata', 'update'], 'result')
  .end('result') as typeof recordScheduledWake;

class MailboxAdmissionRepository {
  constructor(
    private readonly db: Database,
    private readonly changes?: Changes
  ) {}

  enqueue(entry: MailboxEntry) {
    return enqueueMailboxEntry(new JobQueueRepository(this.db), entry);
  }

  enqueueScheduled(
    entry: MailboxEntry,
    metadata: ScheduleWakeMetadata,
    update?: ScheduleWakeNoteUpdate
  ): WakeResult {
    return enqueueScheduled(this.db, this.changes, entry, metadata, update);
  }
}

export const enqueueMailboxAdmission = defineRepositoryOp(
  'mailbox.enqueue',
  'write',
  MailboxAdmissionRepository,
  ['enqueue', 'enqueueScheduled']
);
