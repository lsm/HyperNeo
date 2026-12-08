import { sdkNeoWakeQueue } from '../../storage/repositories/sdk-message-transactions.ts';
import { NeoRepository } from '../../storage/repositories/neo-repository.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../../storage/database.ts';
import {
  DeadLetterImmediatelyError,
  type JobQueueProcessor,
} from '../../storage/job-queue-processor.ts';
import type { JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import { createMailboxExpireHandler } from '../job-handlers/mailbox-expire.handler.ts';
import { MAILBOX_EXPIRE_FIRE } from '../job-queue-constants.ts';
import type { AttendSessionAttention } from '../neo/attention/tell.ts';
import type { SessionManager } from '../session-manager.ts';
import {
  createMailboxDeferredReplayScheduler,
  type MailboxDeferredReplayScheduler,
  type MailboxDeferredReplaySchedulerDeps,
} from './deferred-replay-scheduler.ts';
import { createMailboxDeliveryHandler, type MailboxDeliveryDeps } from './delivery.ts';
import { MAILBOX_LANE } from './enqueue.ts';
import type { MailboxEntry } from './entry.ts';
import { decodeUlidTimestamp } from './ulid.ts';
import {
  createMailboxDeadHandler,
  materializeMailboxFailure,
  createMailboxSenderNotifier,
  type MailboxFailureDeps,
} from './failure.ts';

interface MailboxRegistrationDeps {
  jobQueue: JobQueueRepository;
  jobProcessor: Pick<JobQueueProcessor, 'register'>;
  mailboxExpireProcessor: Pick<JobQueueProcessor, 'register'>;
  db: Pick<Database, 'getDatabase' | 'getSDKMessageRepo' | 'saveUserMessage'>;
  internalEventBus: MailboxDeferredReplaySchedulerDeps['internalEventBus'];
  sessionManager: Pick<
    SessionManager,
    'getCachedSession' | 'setMailboxDeferredReplaySuppressor'
  > | null;
  isSessionHeldByTaskLimit: (sessionId: string) => boolean;
  getSession: MailboxDeliveryDeps['getSession'];
  isSessionArchived: MailboxDeliveryDeps['isSessionArchived'];
  captureAdmission?: MailboxDeliveryDeps['captureAdmission'];
  attendSessionAttention: AttendSessionAttention;
  logError: (message: string) => void;
}

function createReplayScheduler(deps: MailboxRegistrationDeps): MailboxDeferredReplayScheduler {
  return createMailboxDeferredReplayScheduler({
    internalEventBus: deps.internalEventBus,
    sessionManager: deps.sessionManager,
    isSessionHeldByTaskLimit: deps.isSessionHeldByTaskLimit,
  });
}

function attachReplaySuppressor(
  deps: MailboxRegistrationDeps,
  scheduler: MailboxDeferredReplayScheduler
): void {
  deps.sessionManager?.setMailboxDeferredReplaySuppressor((sessionId) =>
    scheduler.cancel(sessionId)
  );
}

function createFailureDeps(deps: MailboxRegistrationDeps): MailboxFailureDeps {
  return {
    sdkMessageRepo: deps.db.getSDKMessageRepo(),
    saveFailed: (sessionId, message, origin) =>
      deps.db.saveUserMessage(sessionId, message, 'failed', origin),
    publishFailed: async (sessionId, dbMessageId) => {
      await deps.internalEventBus
        .publish('messages.statusChanged', {
          sessionId,
          messageIds: [dbMessageId],
          status: 'failed',
        })
        .catch(() => {});
    },
    settleSkipped: (sessionId, messageUuid) =>
      deps.sessionManager?.getCachedSession(sessionId)?.settleSkippedDelivery(messageUuid) ??
      Promise.resolve(),
    notifySender: createMailboxSenderNotifier(deps.jobQueue),
  };
}

function registerExpiration(deps: MailboxRegistrationDeps, failure: MailboxFailureDeps): void {
  deps.mailboxExpireProcessor.register(
    MAILBOX_EXPIRE_FIRE,
    createMailboxExpireHandler(deps.jobQueue, (job) => void materializeMailboxFailure(job, failure))
  );
}

async function prepareMailboxEntry(
  deps: MailboxRegistrationDeps,
  entry: MailboxEntry,
  jobId: string
): Promise<MailboxEntry | null> {
  if (
    entry.to.kind !== 'session' ||
    new NeoRepository(deps.db.getDatabase()).getBindingBySession(entry.to.sessionId)?.kind !== 'neo'
  )
    return entry;

  const {
    neoAttentionKind: kind,
    message: { content },
  } = entry.message;
  if (kind) {
    if (typeof content !== 'string')
      throw new DeadLetterImmediatelyError('mailbox: Neo attention requires text');
    const sessionId = entry.to.sessionId;
    const attended = await deps.attendSessionAttention(sessionId, {
      kind,
      subject: { type: 'mailbox', id: entry.id },
      since: decodeUlidTimestamp(entry.id),
      targetSessionId: sessionId,
      facts: {
        text: content,
        origin: entry.origin,
        messageUuid: entry.messageUuid ?? entry.id,
      },
    });
    if (attended !== true) throw new Error('mailbox: Neo attention target is unavailable');
    return null;
  }

  return deps.db.getSDKMessageRepo().runWrite(sdkNeoWakeQueue, {
    prepare: [
      entry,
      jobId,
      entry.origin === 'chat' || !!entry.message.workerReportKind || !!entry.message.neoWakeEvent,
    ],
  });
}

function registerDelivery(
  deps: MailboxRegistrationDeps,
  scheduler: MailboxDeferredReplayScheduler,
  failure: MailboxFailureDeps
): void {
  deps.jobProcessor.register(
    MAILBOX_LANE,
    createMailboxDeliveryHandler({
      jobQueue: deps.jobQueue,
      db: deps.db.getDatabase(),
      sdkMessageRepo: deps.db.getSDKMessageRepo(),
      prepareEntry: (entry, jobId) => prepareMailboxEntry(deps, entry, jobId),
      getSession: deps.getSession,
      captureAdmission: deps.captureAdmission,
      isSessionArchived: deps.isSessionArchived,
      publishStatusChanged: (sessionId, dbId, status) => {
        void deps.internalEventBus
          .publish('messages.statusChanged', { sessionId, messageIds: [dbId], status })
          .catch(() => {});
      },
      scheduleDeferredReplay: (sessionId) => {
        scheduler.schedule(sessionId);
      },
      publishDeferredStatus: async (sessionId, dbMessageId) => {
        await deps.internalEventBus
          .publish('messages.statusChanged', {
            sessionId,
            messageIds: [dbMessageId],
            status: 'deferred',
          })
          .catch(() => {});
      },
      publishFailed: failure.publishFailed,
    }),
    {
      dequeueMode: { kind: 'session-fifo', sessionIdPath: '$.to.sessionId' },
      onDead: createMailboxDeadHandler(deps.logError, failure),
    }
  );
}

const runRegisterMailboxJobs = (superpipe()('register-mailbox-jobs') as PipelineAPI)
  .input(['deps'])
  .pipe(createReplayScheduler, 'deps', 'scheduler')
  .pipe(attachReplaySuppressor, ['deps', 'scheduler'])
  .pipe(createFailureDeps, 'deps', 'failure')
  .pipe(registerExpiration, ['deps', 'failure'])
  .pipe(registerDelivery, ['deps', 'scheduler', 'failure'])
  .end('scheduler') as (deps: MailboxRegistrationDeps) => MailboxDeferredReplayScheduler;

export function registerMailboxJobs(deps: MailboxRegistrationDeps): MailboxDeferredReplayScheduler {
  return runRegisterMailboxJobs(deps);
}
