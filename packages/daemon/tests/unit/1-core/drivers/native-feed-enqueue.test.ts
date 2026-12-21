import { afterEach, beforeEach, describe, expect, test, spyOn } from 'bun:test';
import {
  createTranscriptRefreshHandler,
  scheduleTranscriptRefresh,
  WORK_TRANSCRIPT_REFRESH,
} from '../../../../src/lib/drivers/transcript-refresh';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { createMailboxTestDb, type MailboxTestDb } from '../../../helpers/mailbox-test-db';

describe('transcript refresh admission', () => {
  let fixture: MailboxTestDb;
  beforeEach(() => {
    fixture = createMailboxTestDb();
  });
  afterEach(() => fixture.close());

  const pending = () =>
    fixture.jobQueue.listJobs({ queue: WORK_TRANSCRIPT_REFRESH, status: 'pending' });

  test('retains the retry budget and one-minute due time', async () => {
    const before = Date.now();
    await scheduleTranscriptRefresh(fixture.jobQueue);
    const jobs = pending();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].payload).toEqual({});
    expect(jobs[0].runAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(jobs[0].runAt).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(jobs[0].maxRetries).toBe(3);
    expect(jobs[0].retryCount).toBe(0);
  });

  test('retains one pending successor unchanged across concurrent retries', async () => {
    await scheduleTranscriptRefresh(fixture.jobQueue);
    const original = pending();
    await Promise.all([
      scheduleTranscriptRefresh(fixture.jobQueue),
      scheduleTranscriptRefresh(fixture.jobQueue),
    ]);
    expect(pending()).toEqual(original);
  });

  test('admits a pending successor while its matching predecessor is processing', async () => {
    const predecessor = fixture.jobQueue.enqueue({
      queue: WORK_TRANSCRIPT_REFRESH,
      payload: {},
    });
    fixture.jobQueue.dequeue(WORK_TRANSCRIPT_REFRESH);
    await scheduleTranscriptRefresh(fixture.jobQueue);
    expect(fixture.jobQueue.getJob(predecessor.id)?.status).toBe('processing');
    expect(pending()).toHaveLength(1);
    expect(pending()[0].id).not.toBe(predecessor.id);
  });

  test('startup retires an interrupted pass and advances its existing successor', async () => {
    const job = fixture.jobQueue.enqueue({ queue: WORK_TRANSCRIPT_REFRESH, payload: {} });
    fixture.jobQueue.dequeue(WORK_TRANSCRIPT_REFRESH);
    await scheduleTranscriptRefresh(fixture.jobQueue);
    const [successor] = pending();
    await scheduleTranscriptRefresh(fixture.jobQueue, true);
    expect(fixture.jobQueue.getJob(job.id)?.status).toBe('dead');
    expect(pending()).toHaveLength(1);
    expect(pending()[0].id).toBe(successor.id);
    expect(pending()[0].runAt).toBeLessThan(successor.runAt);
    expect(pending()[0].runAt).toBeLessThanOrEqual(Date.now());
  });

  test('an unexpected failure still schedules the next pass', async () => {
    const job = fixture.jobQueue.enqueue({ queue: WORK_TRANSCRIPT_REFRESH, payload: {} });
    fixture.jobQueue.dequeue(WORK_TRANSCRIPT_REFRESH);
    const refresh = createTranscriptRefreshHandler(
      fixture.jobQueue,
      () => {
        throw new Error('settings unavailable');
      },
      new AbortController().signal
    );

    await expect(refresh(job)).rejects.toThrow('settings unavailable');
    expect(pending()).toHaveLength(1);
  });

  test('waits for its writer receipt before resolving admission', async () => {
    const inline = new DbGateway(':memory:', fixture.db);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const requested = new Promise<void>((resolve) => {
      entered = resolve;
    });
    bindGateway(fixture.db, {
      call: async (...args) => {
        entered();
        await gate;
        return Reflect.apply(inline.call, inline, args);
      },
    } as DbGateway);
    let settled = false;
    const result = scheduleTranscriptRefresh(fixture.jobQueue).then(() => {
      settled = true;
    });
    await requested;
    try {
      expect(settled).toBe(false);
      expect(pending()).toEqual([]);
    } finally {
      release();
    }
    await result;
    expect(settled).toBe(true);
    expect(pending()).toHaveLength(1);
  });

  test('does not replay admission on main when its writer is unavailable', async () => {
    bindGateway(fixture.db, {
      call: async () => {
        throw new Error('writer unavailable');
      },
    } as unknown as DbGateway);
    await expect(scheduleTranscriptRefresh(fixture.jobQueue)).rejects.toThrow('writer unavailable');
    expect(pending()).toEqual([]);
  });

  test('rolls back insertion when receipt loading fails', async () => {
    const getJob = spyOn(JobQueueRepository.prototype, 'getJob').mockImplementation(() => {
      throw new Error('receipt unavailable');
    });
    try {
      await expect(scheduleTranscriptRefresh(fixture.jobQueue)).rejects.toThrow(
        'receipt unavailable'
      );
      expect(pending()).toEqual([]);
    } finally {
      getJob.mockRestore();
    }
  });
});
