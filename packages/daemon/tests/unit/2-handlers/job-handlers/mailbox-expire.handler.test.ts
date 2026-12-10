import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createMailboxExpireHandler,
  enqueueMailboxExpireIfMissing,
} from '../../../../src/lib/job-handlers/mailbox-expire.handler';
import { MAILBOX_EXPIRE_FIRE } from '../../../../src/lib/job-queue-constants';
import { enqueueMailboxEntry } from '../../../../src/lib/mailbox/enqueue';
import type { MailboxEntry } from '../../../../src/lib/mailbox/entry';
import { createUlid } from '../../../../src/lib/mailbox/ulid';
import type { Job } from '../../../../src/storage/repositories/job-queue-repository';
import { createMailboxTestDb, type MailboxTestDb } from '../../../helpers/mailbox-test-db';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway';
import { mailboxExpiryReads } from '../../../../src/storage/repositories/mailbox-expiry-commands';

const fakeJob = {
  id: 'mailbox-expire-job',
  queue: MAILBOX_EXPIRE_FIRE,
  status: 'processing',
  payload: {},
  result: null,
  error: null,
  priority: 0,
  maxRetries: 3,
  retryCount: 0,
  runAt: Date.now(),
  createdAt: Date.now(),
  startedAt: Date.now(),
  heartbeatAt: Date.now(),
  completedAt: null,
  claimToken: 'claim-1',
} as Job;

function expiredEntry(messageUuid?: string): MailboxEntry {
  return {
    id: createUlid(Date.now() - 120_000),
    to: { kind: 'session', sessionId: 'sess-1' },
    origin: 'test',
    ...(messageUuid ? { messageUuid } : {}),
    deliveryMode: 'immediate',
    message: {
      type: 'user',
      message: { content: 'hello' },
      parent_tool_use_id: null,
    },
    status: 'enqueued',
    policy: { ttlMs: 60_000, maxAttempts: 5, priority: 0 },
  };
}

describe('createMailboxExpireHandler', () => {
  let mailbox: MailboxTestDb;

  beforeEach(() => {
    mailbox = createMailboxTestDb();
  });

  afterEach(() => {
    mailbox.close();
  });

  test('preserves the next sweep when expiration fails', async () => {
    const inline = new DbGateway(':memory:', mailbox.db);
    bindGateway(mailbox.db, {
      call: (op, method, ...args) => {
        if (op === mailboxExpiryReads) return Promise.reject(new Error('sqlite busy'));
        return Reflect.apply(inline.call, inline, [op, method, ...args]);
      },
    } as DbGateway);

    await expect(createMailboxExpireHandler(mailbox.jobQueue)(fakeJob)).rejects.toThrow(
      'sqlite busy'
    );
    const pending = mailbox.jobQueue.listJobs({
      queue: MAILBOX_EXPIRE_FIRE,
      status: 'pending',
      limit: 10,
    });
    expect(pending).toHaveLength(1);
  });

  test('concurrent expiry handlers retain a single pending successor', async () => {
    const handler = createMailboxExpireHandler(mailbox.jobQueue);
    await Promise.all([handler(fakeJob), handler(fakeJob)]);
    const pending = mailbox.jobQueue.listJobs({ queue: MAILBOX_EXPIRE_FIRE, status: 'pending' });
    expect(pending).toHaveLength(1);
    const due = pending[0].runAt;
    await handler(fakeJob);
    expect(mailbox.jobQueue.getJob(pending[0].id)?.runAt).toBe(due);
  });

  test('expires mailbox entries and self-schedules the next sweep', async () => {
    const entry = expiredEntry();
    enqueueMailboxEntry(mailbox.jobQueue, entry);
    const before = Date.now();

    const result = await createMailboxExpireHandler(mailbox.jobQueue)(fakeJob);

    const after = Date.now();
    const expired = mailbox.rows().find((row) => JSON.parse(row.payload).id === entry.id);
    const pending = mailbox.jobQueue.listJobs({
      queue: MAILBOX_EXPIRE_FIRE,
      status: 'pending',
      limit: 10,
    });
    expect(expired?.status).toBe('dead');
    expect(result.expired).toBe(1);
    expect(pending).toHaveLength(1);
    expect(pending[0].runAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(pending[0].runAt).toBeLessThanOrEqual(after + 60_000);
    expect(result.nextRunAt).toBe(pending[0].runAt);
  });

  test('reports each expired seeded entry through the failure callback', async () => {
    const entry = expiredEntry('accepted-message');
    const onExpired = mock(() => {});
    enqueueMailboxEntry(mailbox.jobQueue, entry);

    await createMailboxExpireHandler(mailbox.jobQueue, onExpired)(fakeJob);

    expect(onExpired).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'dead',
        error: 'mailbox: entry expired (ttl)',
        payload: expect.objectContaining({ messageUuid: 'accepted-message' }),
      })
    );
  });
});

describe('enqueueMailboxExpireIfMissing', () => {
  let mailbox: MailboxTestDb;

  beforeEach(() => {
    mailbox = createMailboxTestDb();
  });

  afterEach(() => {
    mailbox.close();
  });

  test('re-seeds a missing sweep without duplicating a pending one', async () => {
    await enqueueMailboxExpireIfMissing(mailbox.jobQueue, 100);
    await enqueueMailboxExpireIfMissing(mailbox.jobQueue, 200);

    const pending = mailbox.jobQueue.listJobs({
      queue: MAILBOX_EXPIRE_FIRE,
      status: 'pending',
      limit: 10,
    });
    expect(pending).toHaveLength(1);
    expect(pending[0].runAt).toBe(100);
  });
});
