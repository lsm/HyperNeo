import { runMigration445 } from '../../../../src/storage/schema/m445-job-queue-message-lookup-index';
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';

describe('JobQueueRepository', () => {
  let db: Database;
  let repository: JobQueueRepository;

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(`
			CREATE TABLE job_queue (
				id TEXT PRIMARY KEY,
				queue TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'pending'
					CHECK(status IN ('pending', 'processing', 'completed', 'failed', 'dead')),
				payload TEXT NOT NULL DEFAULT '{}',
				result TEXT,
				error TEXT,
				priority INTEGER NOT NULL DEFAULT 0,
				max_retries INTEGER NOT NULL DEFAULT 3,
				retry_count INTEGER NOT NULL DEFAULT 0,
				run_at INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				started_at INTEGER,
				heartbeat_at INTEGER,
				completed_at INTEGER
			);

			CREATE INDEX idx_job_queue_dequeue ON job_queue(queue, status, priority DESC, run_at ASC);
			CREATE INDEX idx_job_queue_status ON job_queue(status);
		`);
    repository = new JobQueueRepository(db as any);
  });

  afterEach(() => {
    db.close();
  });

  describe('enqueue', () => {
    it('creates a job with correct defaults', () => {
      const before = Date.now();
      const job = repository.enqueue({ queue: 'test', payload: { action: 'run' } });
      const after = Date.now();

      expect(job.status).toBe('pending');
      expect(job.priority).toBe(0);
      expect(job.maxRetries).toBe(3);
      expect(job.retryCount).toBe(0);
      expect(job.runAt).toBeGreaterThanOrEqual(before);
      expect(job.runAt).toBeLessThanOrEqual(after);
      expect(job.startedAt).toBeNull();
      expect(job.completedAt).toBeNull();
      expect(job.error).toBeNull();
      expect(job.result).toBeNull();
    });

    it('respects custom priority, maxRetries, and runAt', () => {
      const futureTime = Date.now() + 60_000;
      const job = repository.enqueue({
        queue: 'test',
        payload: {},
        priority: 10,
        maxRetries: 5,
        runAt: futureTime,
      });

      expect(job.priority).toBe(10);
      expect(job.maxRetries).toBe(5);
      expect(job.runAt).toBe(futureTime);
    });

    it('stores payload as JSON and retrieves it correctly', () => {
      const payload = { action: 'process', data: { count: 42, tags: ['a', 'b'] } };
      const job = repository.enqueue({ queue: 'test', payload });

      expect(job.payload).toEqual(payload);
    });

    it('atomically skips duplicate active jobs by payload fields', () => {
      const first = repository.enqueueUniquePending({
        queue: 'conversation-friction',
        payload: { scopeId: 'scope-1', taskId: 'task-1' },
        matchPayload: { scopeId: 'scope-1', taskId: 'task-1' },
      });
      const duplicate = repository.enqueueUniquePending({
        queue: 'conversation-friction',
        payload: { scopeId: 'scope-1', taskId: 'task-1' },
        matchPayload: { scopeId: 'scope-1', taskId: 'task-1' },
      });
      const nullKey = repository.enqueueUniquePending({
        queue: 'conversation-friction',
        payload: { scopeId: 'scope-1', taskId: null },
        matchPayload: { scopeId: 'scope-1', taskId: null },
      });
      const nullKeyDuplicate = repository.enqueueUniquePending({
        queue: 'conversation-friction',
        payload: { scopeId: 'scope-1', taskId: null },
        matchPayload: { scopeId: 'scope-1', taskId: null },
      });
      const other = repository.enqueueUniquePending({
        queue: 'conversation-friction',
        payload: { scopeId: 'scope-1', taskId: 'task-2' },
        matchPayload: { scopeId: 'scope-1', taskId: 'task-2' },
      });

      expect(first).not.toBeNull();
      expect(duplicate).toBeNull();
      expect(nullKey).not.toBeNull();
      expect(nullKeyDuplicate).toBeNull();
      expect(other).not.toBeNull();
      expect(repository.listJobs({ queue: 'conversation-friction', limit: 10 })).toHaveLength(3);
    });

    it('assigns each job a unique UUID', () => {
      const job1 = repository.enqueue({ queue: 'test', payload: {} });
      const job2 = repository.enqueue({ queue: 'test', payload: {} });
      const job3 = repository.enqueue({ queue: 'test', payload: {} });

      expect(job1.id).not.toBe(job2.id);
      expect(job2.id).not.toBe(job3.id);
      expect(job1.id).not.toBe(job3.id);
    });
  });

  describe('dequeue', () => {
    it('claims pending jobs and marks them as processing', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      const [job] = repository.dequeue('test');

      expect(job.status).toBe('processing');
    });

    it('sets startedAt timestamp', () => {
      const before = Date.now();
      repository.enqueue({ queue: 'test', payload: {} });
      const [job] = repository.dequeue('test');
      const after = Date.now();

      expect(job.startedAt).not.toBeNull();
      expect(job.startedAt!).toBeGreaterThanOrEqual(before);
      expect(job.startedAt!).toBeLessThanOrEqual(after);
    });

    it('respects priority ordering (higher priority first)', () => {
      repository.enqueue({ queue: 'test', payload: { p: 0 }, priority: 0 });
      repository.enqueue({ queue: 'test', payload: { p: 5 }, priority: 5 });
      repository.enqueue({ queue: 'test', payload: { p: 2 }, priority: 2 });

      const jobs = repository.dequeue('test', 3);

      expect(jobs[0].payload.p).toBe(5);
      expect(jobs[1].payload.p).toBe(2);
      expect(jobs[2].payload.p).toBe(0);
    });

    it('only dequeues jobs where run_at <= now', () => {
      repository.enqueue({ queue: 'test', payload: { label: 'ready' }, runAt: Date.now() - 1000 });
      repository.enqueue({
        queue: 'test',
        payload: { label: 'future' },
        runAt: Date.now() + 60_000,
      });

      const jobs = repository.dequeue('test', 10);

      expect(jobs.length).toBe(1);
      expect(jobs[0].payload.label).toBe('ready');
    });

    it('does NOT dequeue future-scheduled jobs', () => {
      repository.enqueue({ queue: 'test', payload: {}, runAt: Date.now() + 60_000 });

      const jobs = repository.dequeue('test');

      expect(jobs.length).toBe(0);
    });

    it('does NOT dequeue already-processing jobs', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      repository.dequeue('test', 1);

      const jobs = repository.dequeue('test', 1);

      expect(jobs.length).toBe(0);
    });

    it('returns empty array when no pending jobs', () => {
      const jobs = repository.dequeue('test');

      expect(jobs).toEqual([]);
    });

    it('respects limit parameter', () => {
      for (let i = 0; i < 5; i++) {
        repository.enqueue({ queue: 'test', payload: { i } });
      }

      const jobs = repository.dequeue('test', 3);

      expect(jobs.length).toBe(3);
    });

    it('multiple dequeues do not return the same job', () => {
      repository.enqueue({ queue: 'test', payload: { n: 1 } });
      repository.enqueue({ queue: 'test', payload: { n: 2 } });
      repository.enqueue({ queue: 'test', payload: { n: 3 } });

      const first = repository.dequeue('test', 2);
      const second = repository.dequeue('test', 2);

      expect(first.length).toBe(2);
      expect(second.length).toBe(1);

      const firstIds = new Set(first.map((j) => j.id));
      expect(firstIds.has(second[0].id)).toBe(false);
    });
  });

  describe('complete', () => {
    it('marks job as completed with completedAt timestamp', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      const [dequeued] = repository.dequeue('test');
      const before = Date.now();
      const job = repository.complete(dequeued.id);
      const after = Date.now();

      expect(job).not.toBeNull();
      expect(job!.status).toBe('completed');
      expect(job!.completedAt).not.toBeNull();
      expect(job!.completedAt!).toBeGreaterThanOrEqual(before);
      expect(job!.completedAt!).toBeLessThanOrEqual(after);
    });

    it('stores result JSON', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      const [dequeued] = repository.dequeue('test');
      const result = { success: true, count: 7 };
      const job = repository.complete(dequeued.id, result);

      expect(job!.result).toEqual(result);
    });

    it('returns null for non-existent job', () => {
      const job = repository.complete('non-existent-id');

      expect(job).toBeNull();
    });

    it('returns null for job not in processing status', () => {
      const enqueued = repository.enqueue({ queue: 'test', payload: {} });

      const job = repository.complete(enqueued.id);

      expect(job).toBeNull();
    });
  });

  describe('fail', () => {
    it('resets job to pending with incremented retryCount when retries remain', () => {
      repository.enqueue({ queue: 'test', payload: {}, maxRetries: 3 });
      const [dequeued] = repository.dequeue('test');
      const job = repository.fail(dequeued.id, 'timeout');

      expect(job!.status).toBe('pending');
      expect(job!.retryCount).toBe(1);
    });

    it('sets run_at to future time (exponential backoff)', () => {
      repository.enqueue({ queue: 'test', payload: {}, maxRetries: 3 });
      const [dequeued] = repository.dequeue('test');
      const before = Date.now();
      const job = repository.fail(dequeued.id, 'timeout');

      expect(job!.runAt).toBeGreaterThan(before);
    });

    it('clears startedAt on retry', () => {
      repository.enqueue({ queue: 'test', payload: {}, maxRetries: 3 });
      const [dequeued] = repository.dequeue('test');
      expect(dequeued.startedAt).not.toBeNull();

      const job = repository.fail(dequeued.id, 'error');

      expect(job!.startedAt).toBeNull();
    });

    it('marks job as dead when retryCount >= maxRetries', () => {
      repository.enqueue({ queue: 'test', payload: {}, maxRetries: 1 });
      const [first] = repository.dequeue('test');
      repository.fail(first.id, 'err');
      db.prepare(`UPDATE job_queue SET run_at = ? WHERE id = ?`).run(Date.now() - 1, first.id);
      const [second] = repository.dequeue('test');
      const dead = repository.fail(second.id, 'final error');

      expect(dead!.status).toBe('dead');
    });

    it('sets completedAt when job becomes dead', () => {
      repository.enqueue({ queue: 'test', payload: {}, maxRetries: 0 });
      const [dequeued] = repository.dequeue('test');
      const before = Date.now();
      const job = repository.fail(dequeued.id, 'fatal');
      const after = Date.now();

      expect(job!.status).toBe('dead');
      expect(job!.completedAt).not.toBeNull();
      expect(job!.completedAt!).toBeGreaterThanOrEqual(before);
      expect(job!.completedAt!).toBeLessThanOrEqual(after);
    });

    it('stores error message', () => {
      repository.enqueue({ queue: 'test', payload: {}, maxRetries: 3 });
      const [dequeued] = repository.dequeue('test');
      const job = repository.fail(dequeued.id, 'something broke');

      expect(job!.error).toBe('something broke');
    });

    it('returns null for non-existent job', () => {
      const job = repository.fail('non-existent-id', 'error');

      expect(job).toBeNull();
    });

    it('fail() on a pending job still applies retry logic', () => {
      const job = repository.enqueue({ queue: 'test', payload: {}, maxRetries: 3 });
      expect(job.status).toBe('pending');

      const failed = repository.fail(job.id, 'unexpected failure');

      expect(failed).not.toBeNull();
      expect(failed!.status).toBe('pending');
      expect(failed!.retryCount).toBe(1);
      expect(failed!.error).toBe('unexpected failure');
    });

    it('fail() on a completed job resets it to pending if retries remain', () => {
      repository.enqueue({ queue: 'test', payload: {}, maxRetries: 3 });
      const [dequeued] = repository.dequeue('test');
      repository.complete(dequeued.id);

      const completed = repository.getJob(dequeued.id);
      expect(completed!.status).toBe('completed');

      const failed = repository.fail(dequeued.id, 'post-complete failure');

      expect(failed).not.toBeNull();
      expect(failed!.status).toBe('pending');
      expect(failed!.retryCount).toBe(1);
    });

    it('fail() on a dead job with no retries remaining keeps it dead', () => {
      repository.enqueue({ queue: 'test', payload: {}, maxRetries: 0 });
      const [dequeued] = repository.dequeue('test');
      repository.fail(dequeued.id, 'first failure');

      const dead = repository.getJob(dequeued.id);
      expect(dead!.status).toBe('dead');

      const failedAgain = repository.fail(dequeued.id, 'second failure');
      expect(failedAgain).not.toBeNull();
      expect(failedAgain!.status).toBe('dead');
      expect(failedAgain!.error).toBe('second failure');
    });
  });

  describe('getJob', () => {
    it('returns job by id', () => {
      const enqueued = repository.enqueue({ queue: 'test', payload: { key: 'val' } });
      const job = repository.getJob(enqueued.id);

      expect(job).not.toBeNull();
      expect(job!.id).toBe(enqueued.id);
      expect(job!.payload).toEqual({ key: 'val' });
    });

    it('returns null for non-existent id', () => {
      const job = repository.getJob('does-not-exist');

      expect(job).toBeNull();
    });
  });

  describe('listActiveByPayload', () => {
    it('returns every active row matching nested payload fields', () => {
      const matching = repository.enqueue({
        queue: 'mailbox',
        payload: { to: { kind: 'session', sessionId: 's1' }, messageUuid: 'u1' },
      });
      repository.enqueue({
        queue: 'mailbox',
        payload: { to: { kind: 'session', sessionId: 's2' }, messageUuid: 'u1' },
      });
      repository.enqueue({
        queue: 'other',
        payload: { to: { kind: 'session', sessionId: 's1' }, messageUuid: 'u1' },
      });
      const doomed = repository.enqueue({
        queue: 'mailbox',
        payload: { to: { kind: 'session', sessionId: 's1' }, messageUuid: 'u1' },
      });
      repository.markDeadIfActive(doomed.id, 'delivery failed');

      const active = repository.listActiveByPayload('mailbox', {
        'to.sessionId': 's1',
        messageUuid: 'u1',
      });

      expect(active.map((job) => job.id)).toEqual([matching.id]);
      expect(repository.listActiveByPayload('mailbox', { 'to.sessionId': 's9' })).toEqual([]);
    });
  });

  describe('getLatestByPayload', () => {
    beforeEach(() => runMigration445(db));
    it('keeps queue and session scope plus rowid ties for full message payloads', () => {
      const body = 'Complete stored report 🦊'.repeat(1000);
      const payload = { to: { sessionId: 'target' }, messageUuid: 'message', body };
      repository.enqueue({ queue: 'mailbox', payload, createdAt: 100 });
      const latest = repository.enqueue({ queue: 'mailbox', payload, createdAt: 100 });
      repository.markDeadIfActive(latest.id, 'latest failure');
      repository.enqueue({ queue: 'other', payload, createdAt: 200 });
      repository.enqueue({
        queue: 'mailbox',
        payload: { ...payload, to: { sessionId: 'other' } },
        createdAt: 200,
      });
      const found = repository.getLatestByPayload('mailbox', {
        'to.sessionId': 'target',
        messageUuid: 'message',
      });
      expect(found?.id).toBe(latest.id);
      expect(found?.error).toBe('latest failure');
      expect(found?.payload).toEqual(payload);
      expect(repository.getLatestByPayload('mailbox', { messageUuid: 'absent' })).toBeNull();
      expect(repository.getLatestByPayload('mailbox', {})).toBeNull();
    });

    it('preserves explicit JSON null matching separately from absent fields', () => {
      const missing = repository.enqueue({ queue: 'mailbox', payload: {} });
      const explicit = repository.enqueue({ queue: 'mailbox', payload: { messageUuid: null } });
      repository.enqueue({ queue: 'mailbox', payload: {} });
      expect(repository.getLatestByPayload('mailbox', { messageUuid: null })?.id).toBe(explicit.id);
      expect(repository.getLatestByPayload('mailbox', { messageUuid: null })?.id).not.toBe(
        missing.id
      );
    });

    it('returns the newest queue row matching payload fields across statuses', () => {
      repository.enqueue({ queue: 'mailbox', payload: { id: 'entry-1', attempt: 1 } });
      const newest = repository.enqueue({
        queue: 'mailbox',
        payload: { id: 'entry-1', attempt: 2 },
      });
      repository.enqueue({ queue: 'other', payload: { id: 'entry-1' } });
      repository.markDeadIfActive(newest.id, 'delivery failed');

      expect(repository.getLatestByPayload('mailbox', { id: 'entry-1' })?.id).toBe(newest.id);
      expect(repository.getLatestByPayload('mailbox', { id: 'missing' })).toBeNull();
    });
  });

  describe('listJobs', () => {
    it('lists all jobs when no filter', () => {
      repository.enqueue({ queue: 'queue-a', payload: {} });
      repository.enqueue({ queue: 'queue-b', payload: {} });
      repository.enqueue({ queue: 'queue-c', payload: {} });

      const jobs = repository.listJobs({});

      expect(jobs.length).toBe(3);
    });

    it('filters by queue', () => {
      repository.enqueue({ queue: 'alpha', payload: {} });
      repository.enqueue({ queue: 'alpha', payload: {} });
      repository.enqueue({ queue: 'beta', payload: {} });

      const jobs = repository.listJobs({ queue: 'alpha' });

      expect(jobs.length).toBe(2);
      expect(jobs.every((j) => j.queue === 'alpha')).toBe(true);
    });

    it('filters by status', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      repository.enqueue({ queue: 'test', payload: {} });
      const toProcess = repository.enqueue({ queue: 'test', payload: {} });
      repository.dequeue('test', 1);
      const [processing] = repository.dequeue('test', 1);
      repository.complete(processing.id);

      const pending = repository.listJobs({ status: 'pending' });
      expect(pending.every((j) => j.status === 'pending')).toBe(true);

      const completed = repository.listJobs({ status: 'completed' });
      expect(completed.length).toBe(1);
      expect(completed[0].status).toBe('completed');
    });

    it('filters by both queue and status', () => {
      repository.enqueue({ queue: 'q1', payload: {} });
      repository.enqueue({ queue: 'q2', payload: {} });
      const [q1job] = repository.dequeue('q1', 1);
      repository.complete(q1job.id);

      const jobs = repository.listJobs({ queue: 'q1', status: 'completed' });

      expect(jobs.length).toBe(1);
      expect(jobs[0].queue).toBe('q1');
      expect(jobs[0].status).toBe('completed');
    });

    it('respects limit', () => {
      for (let i = 0; i < 10; i++) {
        repository.enqueue({ queue: 'test', payload: { i } });
      }

      const jobs = repository.listJobs({ limit: 3 });

      expect(jobs.length).toBe(3);
    });

    it('filters by status array (returns jobs matching any of the statuses)', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      repository.enqueue({ queue: 'test', payload: {} });
      const [processing] = repository.dequeue('test', 1);
      repository.complete(processing.id);

      const jobs = repository.listJobs({ status: ['pending', 'completed'] });

      expect(jobs.length).toBe(2);
      expect(jobs.every((j) => j.status === 'pending' || j.status === 'completed')).toBe(true);
    });

    it('filters by status array — only matching statuses returned', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      repository.enqueue({ queue: 'test', payload: {} });
      repository.dequeue('test', 1);

      const jobs = repository.listJobs({ status: ['pending'] });

      expect(jobs.length).toBe(1);
      expect(jobs[0].status).toBe('pending');
    });

    it('returns empty array for empty status array', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      repository.enqueue({ queue: 'test', payload: {} });

      const jobs = repository.listJobs({ status: [] });

      expect(jobs).toEqual([]);
    });

    it('string status still works (backward compatible)', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      repository.enqueue({ queue: 'test', payload: {} });
      repository.dequeue('test', 1);

      const jobs = repository.listJobs({ status: 'pending' });

      expect(jobs.length).toBe(1);
      expect(jobs[0].status).toBe('pending');
    });

    it('orders by created_at DESC', async () => {
      repository.enqueue({ queue: 'test', payload: { order: 1 } });
      await new Promise((r) => setTimeout(r, 5));
      repository.enqueue({ queue: 'test', payload: { order: 2 } });
      await new Promise((r) => setTimeout(r, 5));
      repository.enqueue({ queue: 'test', payload: { order: 3 } });

      const jobs = repository.listJobs({});

      expect(jobs[0].payload.order).toBe(3);
      expect(jobs[1].payload.order).toBe(2);
      expect(jobs[2].payload.order).toBe(1);
    });

    it('orders by created_at ASC when oldestFirst is set', async () => {
      repository.enqueue({ queue: 'test', payload: { order: 1 } });
      await new Promise((r) => setTimeout(r, 5));
      repository.enqueue({ queue: 'test', payload: { order: 2 } });
      await new Promise((r) => setTimeout(r, 5));
      repository.enqueue({ queue: 'test', payload: { order: 3 } });

      const jobs = repository.listJobs({ oldestFirst: true });

      expect(jobs[0].payload.order).toBe(1);
      expect(jobs[1].payload.order).toBe(2);
      expect(jobs[2].payload.order).toBe(3);
    });

    it('paginates oldest-first with an after cursor', async () => {
      for (let i = 0; i < 5; i += 1) {
        repository.enqueue({ queue: 'test', payload: { i } });
        await new Promise((r) => setTimeout(r, 5));
      }

      const pages: number[][] = [];
      let after: { createdAt: number; id: string } | undefined;
      let total = 0;
      for (;;) {
        const page = repository.listJobs({ limit: 2, oldestFirst: true, after });
        if (page.length === 0) break;
        pages.push(page.map((job) => job.payload.i as number));
        total += page.length;
        const last = page[page.length - 1];
        after = { createdAt: last.createdAt, id: last.id };
        if (page.length < 2) break;
      }

      expect(pages).toEqual([[0, 1], [2, 3], [4]]);
      expect(total).toBe(5);
    });

    it('paginates past created_at ties using the id tiebreak', () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const job = repository.enqueue({ queue: 'test', payload: { i } });
        ids.push(job.id);
      }
      db.prepare(`UPDATE job_queue SET created_at = 12345`).run();

      const seen: number[] = [];
      let after: { createdAt: number; id: string } | undefined;
      for (;;) {
        const page = repository.listJobs({ limit: 2, oldestFirst: true, after });
        if (page.length === 0) break;
        for (const job of page) seen.push(job.payload.i as number);
        const last = page[page.length - 1];
        after = { createdAt: last.createdAt, id: last.id };
        if (page.length < 2) break;
      }

      expect(seen.length).toBe(5);
      const indexById = new Map(ids.map((id, index) => [id, index]));
      const expected = [...ids].sort().map((id) => indexById.get(id) as number);
      expect(seen).toEqual(expected);
    });
  });

  describe('markDeadIfActive', () => {
    it('dead-letters a pending job', () => {
      const job = repository.enqueue({ queue: 'test', payload: {} });

      const dead = repository.markDeadIfActive(job.id, 'boom');

      expect(dead?.status).toBe('dead');
      expect(dead?.error).toBe('boom');
      expect(dead?.completedAt).not.toBeNull();
      expect(repository.getJob(job.id)?.status).toBe('dead');
    });

    it('dead-letters a processing job regardless of claim', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      const [claimed] = repository.dequeue('test', 1);
      expect(claimed.status).toBe('processing');

      const dead = repository.markDeadIfActive(claimed.id, 'boom');

      expect(dead?.status).toBe('dead');
      expect(dead?.error).toBe('boom');
    });

    it('does not touch a completed job', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      const [claimed] = repository.dequeue('test', 1);
      repository.complete(claimed.id);

      const dead = repository.markDeadIfActive(claimed.id, 'boom');

      expect(dead).toBeNull();
      const job = repository.getJob(claimed.id);
      expect(job?.status).toBe('completed');
      expect(job?.error).toBeNull();
    });

    it('does not touch an already dead job or overwrite its error', () => {
      const job = repository.enqueue({ queue: 'test', payload: {} });
      repository.markDeadIfActive(job.id, 'first');

      const again = repository.markDeadIfActive(job.id, 'second');

      expect(again).toBeNull();
      const row = repository.getJob(job.id);
      expect(row?.status).toBe('dead');
      expect(row?.error).toBe('first');
    });

    it('returns null for an unknown job id', () => {
      expect(repository.markDeadIfActive('missing', 'boom')).toBeNull();
    });

    it('honors an explicit active-status set', () => {
      const job = repository.enqueue({ queue: 'test', payload: {} });

      const dead = repository.markDeadIfActive(job.id, 'boom', ['processing']);

      expect(dead).toBeNull();
      expect(repository.getJob(job.id)?.status).toBe('pending');
    });
  });

  describe('cleanup', () => {
    it('deletes completed jobs older than threshold', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      const [job] = repository.dequeue('test');
      repository.complete(job.id);

      const threshold = Date.now() + 1000;
      const deleted = repository.cleanup(threshold);

      expect(deleted).toBe(1);
      expect(repository.getJob(job.id)).toBeNull();
    });

    it('deletes dead jobs older than threshold', () => {
      repository.enqueue({ queue: 'test', payload: {}, maxRetries: 0 });
      const [job] = repository.dequeue('test');
      repository.fail(job.id, 'fatal');

      const threshold = Date.now() + 1000;
      const deleted = repository.cleanup(threshold);

      expect(deleted).toBe(1);
      expect(repository.getJob(job.id)).toBeNull();
    });

    it('deletes failed jobs older than threshold', () => {
      const now = Date.now();
      const db = (repository as any).db;
      db.exec(`
				INSERT INTO job_queue (id, queue, status, payload, priority, max_retries, retry_count, run_at, created_at, completed_at)
				VALUES ('failed-job', 'test', 'failed', '{}', 0, 3, 1, ${now}, ${now}, ${now})
			`);

      const threshold = now + 1000;
      const deleted = repository.cleanup(threshold);

      expect(deleted).toBe(1);
      expect(repository.getJob('failed-job')).toBeNull();
    });

    it('does NOT delete pending or processing jobs', () => {
      const pending = repository.enqueue({ queue: 'test', payload: {} });
      const enqueued2 = repository.enqueue({ queue: 'test', payload: {} });
      const [processing] = repository.dequeue('test', 1);

      const threshold = Date.now() + 1000;
      const deleted = repository.cleanup(threshold);

      expect(deleted).toBe(0);
      expect(repository.getJob(pending.id)).not.toBeNull();
      expect(repository.getJob(processing.id)).not.toBeNull();
    });

    it('returns count of deleted jobs', () => {
      for (let i = 0; i < 3; i++) {
        repository.enqueue({ queue: 'test', payload: {} });
      }
      const jobs = repository.dequeue('test', 3);
      for (const job of jobs) {
        repository.complete(job.id);
      }

      const threshold = Date.now() + 1000;
      const deleted = repository.cleanup(threshold);

      expect(deleted).toBe(3);
    });
  });

  describe('cleanupCompleted', () => {
    it('deletes completed jobs for the queue older than threshold', () => {
      repository.enqueue({ queue: 'scan', payload: {} });
      const [job] = repository.dequeue('scan');
      repository.complete(job.id);

      const deleted = repository.cleanupCompleted('scan', Date.now() + 1000);

      expect(deleted).toBe(1);
      expect(repository.getJob(job.id)).toBeNull();
    });

    it('keeps completed jobs for other queues', () => {
      repository.enqueue({ queue: 'scan', payload: {} });
      repository.enqueue({ queue: 'other', payload: {} });
      const [scanJob] = repository.dequeue('scan');
      const [otherJob] = repository.dequeue('other');
      repository.complete(scanJob.id);
      repository.complete(otherJob.id);

      const deleted = repository.cleanupCompleted('scan', Date.now() + 1000);

      expect(deleted).toBe(1);
      expect(repository.getJob(scanJob.id)).toBeNull();
      expect(repository.getJob(otherJob.id)).not.toBeNull();
    });

    it('keeps dead jobs in the same queue', () => {
      repository.enqueue({ queue: 'scan', payload: {}, maxRetries: 0 });
      const [job] = repository.dequeue('scan');
      repository.fail(job.id, 'fatal');

      const deleted = repository.cleanupCompleted('scan', Date.now() + 1000);

      expect(deleted).toBe(0);
      expect(repository.getJob(job.id)).not.toBeNull();
      expect(repository.getJob(job.id)?.status).toBe('dead');
    });

    it('keeps completed jobs in the same queue younger than threshold', () => {
      const now = Date.now();
      const db = (repository as any).db;
      db.exec(`
				INSERT INTO job_queue (id, queue, status, payload, priority, max_retries, retry_count, run_at, created_at, completed_at)
				VALUES ('recent-completed', 'scan', 'completed', '{}', 0, 3, 0, ${now}, ${now}, ${now})
			`);

      const deleted = repository.cleanupCompleted('scan', now - 1000);

      expect(deleted).toBe(0);
      expect(repository.getJob('recent-completed')).not.toBeNull();
    });
  });

  describe('reclaimStale', () => {
    it('reclaims processing jobs started before threshold', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      const [job] = repository.dequeue('test');

      const threshold = Date.now() + 1000;
      const reclaimed = repository.reclaimStale(threshold);

      expect(reclaimed).toHaveLength(1);
      const updated = repository.getJob(job.id);
      expect(updated!.status).toBe('pending');
    });

    it('does NOT reclaim pending or completed jobs', () => {
      const pending = repository.enqueue({ queue: 'test', payload: {} });
      const toComplete = repository.enqueue({ queue: 'test', payload: {} });
      const [job] = repository.dequeue('test', 1);
      repository.complete(job.id);

      const threshold = Date.now() + 1000;
      const reclaimed = repository.reclaimStale(threshold);

      expect(reclaimed).toHaveLength(0);
    });

    it('sets status back to pending and clears startedAt', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      const [job] = repository.dequeue('test');
      expect(job.startedAt).not.toBeNull();

      const threshold = Date.now() + 1000;
      repository.reclaimStale(threshold);

      const reclaimed = repository.getJob(job.id);
      expect(reclaimed!.status).toBe('pending');
      expect(reclaimed!.startedAt).toBeNull();
    });

    it('returns count of reclaimed jobs', () => {
      for (let i = 0; i < 4; i++) {
        repository.enqueue({ queue: 'test', payload: {} });
      }
      repository.dequeue('test', 4);

      const threshold = Date.now() + 1000;
      const reclaimed = repository.reclaimStale(threshold);

      expect(reclaimed).toHaveLength(4);
    });

    it('scopes reclamation to the requested queues only', () => {
      repository.enqueue({ queue: 'owned-q', payload: {} });
      repository.enqueue({ queue: 'other-q', payload: {} });
      repository.dequeue('owned-q', 1);
      repository.dequeue('other-q', 1);

      const threshold = Date.now() + 1000;
      const reclaimed = repository.reclaimStale(threshold, ['owned-q']);

      expect(reclaimed).toHaveLength(1);
      expect(reclaimed[0].queue).toBe('owned-q');
      expect(repository.getJob(reclaimed[0].jobId)?.status).toBe('pending');
      const other = repository.listJobs({ queue: 'other-q', status: 'processing' })[0];
      expect(other).toBeDefined();
    });
  });

  describe('claim tokens (dequeue fencing)', () => {
    it('mints a distinct per-job claim token on dequeue that a fenced complete honors', () => {
      repository.enqueue({ queue: 'test', payload: { action: 'a' } });
      repository.enqueue({ queue: 'test', payload: { action: 'b' } });

      const [first, second] = repository.dequeue('test', 2);

      expect(typeof first!.claimToken).toBe('string');
      expect(first!.claimToken!.length).toBeGreaterThan(0);
      expect(second!.claimToken).not.toBe(first!.claimToken);
      expect(repository.getJob(first!.id)?.claimToken).toBe(first!.claimToken);
      expect(repository.getJob(second!.id)?.claimToken).toBe(second!.claimToken);

      const completed = repository.complete(first!.id, { ok: true }, first!.claimToken);
      expect(completed?.status).toBe('completed');
    });

    it('a stale claim cannot complete a job after reclaimStale returned it to pending, and a fresh dequeue mints a new token', () => {
      const job = repository.enqueue({ queue: 'test', payload: { action: 'run' } });
      const [claimed] = repository.dequeue('test', 1);
      expect(claimed!.claimToken).not.toBeNull();

      const threshold = Date.now() + 1000;
      const reclaimed = repository.reclaimStale(threshold);
      expect(reclaimed).toHaveLength(1);
      expect(reclaimed[0].jobId).toBe(job.id);
      expect(reclaimed[0].claimToken).toBe(claimed!.claimToken);
      expect(repository.getJob(job.id)?.status).toBe('pending');

      expect(repository.complete(job.id, { ok: true }, claimed!.claimToken)).toBeNull();
      expect(repository.getJob(job.id)?.status).toBe('pending');

      const [reclaimedJob] = repository.dequeue('test', 1);
      expect(reclaimedJob!.id).toBe(job.id);
      expect(reclaimedJob!.claimToken).not.toBeNull();
      expect(reclaimedJob!.claimToken).not.toBe(claimed!.claimToken);
      expect(repository.getJob(job.id)?.status).toBe('processing');

      expect(repository.complete(job.id, { ok: true }, claimed!.claimToken)).toBeNull();
      expect(repository.getJob(job.id)?.status).toBe('processing');
      const completed = repository.complete(job.id, { ok: true }, reclaimedJob!.claimToken);
      expect(completed?.status).toBe('completed');
    });
  });

  describe('reschedulePending', () => {
    it('refuses old reclaim jitter after a newer claim returns to pending', () => {
      const job = repository.enqueue({ queue: 'test', payload: {} });
      const [oldClaim] = repository.dequeue('test');
      repository.reclaimStale(Date.now() + 1_000);
      const [newClaim] = repository.dequeue('test');
      repository.reclaimStale(Date.now() + 1_000);
      const due = repository.getJob(job.id)!.runAt;
      const fenced = repository.reschedulePending as (
        jobId: string,
        runAt: number,
        claimToken: string | null
      ) => boolean;

      expect(newClaim.claimToken).not.toBe(oldClaim.claimToken);
      expect(fenced.call(repository, job.id, due + 60_000, oldClaim.claimToken)).toBe(false);
      expect(repository.getJob(job.id)!.runAt).toBe(due);
      expect(fenced.call(repository, job.id, due + 2_000, newClaim.claimToken)).toBe(true);
    });

    it("moves a pending job's run_at (the stale-reclaim jitter seam)", () => {
      const job = repository.enqueue({ queue: 'test', payload: {} });
      const later = Date.now() + 5_000;

      expect(repository.reschedulePending(job.id, later)).toBe(true);
      expect(repository.getJob(job.id)?.runAt).toBe(later);
    });

    it('leaves a processing job untouched and reports false', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      const [job] = repository.dequeue('test');
      const originalRunAt = repository.getJob(job.id)!.runAt;

      expect(repository.reschedulePending(job.id, Date.now() + 60_000)).toBe(false);
      const after = repository.getJob(job.id)!;
      expect(after.status).toBe('processing');
      expect(after.runAt).toBe(originalRunAt);
    });

    it('returns false for an unknown job id', () => {
      expect(repository.reschedulePending('non-existent-id', Date.now())).toBe(false);
    });
  });

  describe('deleteJob', () => {
    it('returns true and removes the job when it exists', () => {
      const job = repository.enqueue({ queue: 'test', payload: {} });
      const deleted = repository.deleteJob(job.id);
      expect(deleted).toBe(true);
      expect(repository.getJob(job.id)).toBeNull();
    });

    it('returns false when the job ID does not exist', () => {
      const deleted = repository.deleteJob('non-existent-id');
      expect(deleted).toBe(false);
    });

    it('deletes exactly one row and leaves others untouched', () => {
      const job1 = repository.enqueue({ queue: 'test', payload: { n: 1 } });
      const job2 = repository.enqueue({ queue: 'test', payload: { n: 2 } });
      const job3 = repository.enqueue({ queue: 'test', payload: { n: 3 } });

      repository.deleteJob(job2.id);

      expect(repository.getJob(job1.id)).not.toBeNull();
      expect(repository.getJob(job2.id)).toBeNull();
      expect(repository.getJob(job3.id)).not.toBeNull();
    });
  });

  describe('getActiveDeliveryMessageUuid', () => {
    function enqueueDeliveryJob(args: {
      sessionId: string;
      messageUuid: string;
      status?: string;
    }): void {
      const job = repository.enqueue({
        queue: 'message_delivery',
        payload: {
          sessionId: args.sessionId,
          messageUuid: args.messageUuid,
          origin: 'chat',
          parentToolUseId: null,
        },
      });
      if (args.status && args.status !== 'pending') {
        db.prepare('UPDATE job_queue SET status = ? WHERE id = ?').run(args.status, job.id);
      }
    }

    it('returns the oldest active delivery message for the session', () => {
      enqueueDeliveryJob({ sessionId: 'sess-1', messageUuid: 'msg-first' });
      enqueueDeliveryJob({ sessionId: 'sess-1', messageUuid: 'msg-second' });

      expect(repository.getActiveDeliveryMessageUuid('sess-1')).toBe('msg-first');
    });

    it('returns the message even while its job is processing', () => {
      enqueueDeliveryJob({ sessionId: 'sess-1', messageUuid: 'msg-live', status: 'processing' });

      expect(repository.getActiveDeliveryMessageUuid('sess-1')).toBe('msg-live');
    });

    it('returns null when every delivery job has completed', () => {
      enqueueDeliveryJob({ sessionId: 'sess-1', messageUuid: 'msg-done', status: 'completed' });

      expect(repository.getActiveDeliveryMessageUuid('sess-1')).toBeNull();
    });

    it('ignores delivery jobs of other sessions', () => {
      enqueueDeliveryJob({ sessionId: 'sess-other', messageUuid: 'msg-other' });

      expect(repository.getActiveDeliveryMessageUuid('sess-1')).toBeNull();
    });

    it('returns null for a session with no delivery jobs', () => {
      expect(repository.getActiveDeliveryMessageUuid('sess-1')).toBeNull();
    });
  });

  describe('hasActiveDeliveryJob', () => {
    it('is true while a delivery job is pending or processing for the message', () => {
      const job = repository.enqueue({
        queue: 'message_delivery',
        payload: { sessionId: 'sess-1', messageUuid: 'msg-1', origin: 'chat' },
      });
      expect(repository.hasActiveDeliveryJob('sess-1', 'msg-1')).toBe(true);
      db.prepare('UPDATE job_queue SET status = ? WHERE id = ?').run('processing', job.id);
      expect(repository.hasActiveDeliveryJob('sess-1', 'msg-1')).toBe(true);
    });

    it('is false once the delivery job settles or for another message', () => {
      const job = repository.enqueue({
        queue: 'message_delivery',
        payload: { sessionId: 'sess-1', messageUuid: 'msg-1', origin: 'chat' },
      });
      db.prepare('UPDATE job_queue SET status = ? WHERE id = ?').run('completed', job.id);
      expect(repository.hasActiveDeliveryJob('sess-1', 'msg-1')).toBe(false);
      expect(repository.hasActiveDeliveryJob('sess-1', 'msg-other')).toBe(false);
    });
  });

  describe('claim fence', () => {
    it.each(['fail', 'markDead'] as const)('%s ignores a stale claim token', (method) => {
      repository.enqueue({ queue: 'test', payload: {} });
      const [claimed] = repository.dequeue('test');

      expect(repository[method](claimed.id, 'stale', 'other-claim')).toBeNull();
      expect(repository.getJob(claimed.id)).toEqual(claimed);
    });

    it.each(['fail', 'markDead'] as const)('%s ignores a token once unclaimed', (method) => {
      const job = repository.enqueue({ queue: 'test', payload: {} });
      const [claimed] = repository.dequeue('test');
      repository.requeue(job.id, Date.now(), claimed.claimToken);

      expect(repository[method](job.id, 'late', claimed.claimToken)).toBeNull();
      expect(repository.getJob(job.id)!.error).toBeNull();
    });

    it('fail with the current claim retries, then marks dead', () => {
      repository.enqueue({ queue: 'test', payload: {}, maxRetries: 1, runAt: 0 });
      const [first] = repository.dequeue('test');
      const retried = repository.fail(first.id, 'one', first.claimToken)!;
      expect(retried).toMatchObject({ status: 'pending', retryCount: 1, error: 'one' });

      repository.reschedulePending(first.id, 0);
      const [second] = repository.dequeue('test');
      expect(second.claimToken).not.toBe(first.claimToken);
      const dead = repository.fail(second.id, 'two', second.claimToken)!;
      expect(dead).toMatchObject({ status: 'dead', retryCount: 1, error: 'two' });
    });

    it('markDead with the current claim marks the job dead', () => {
      repository.enqueue({ queue: 'test', payload: {} });
      const [claimed] = repository.dequeue('test');

      const dead = repository.markDead(claimed.id, 'gone', claimed.claimToken)!;

      expect(dead).toMatchObject({ status: 'dead', error: 'gone', retryCount: 0 });
      expect(dead.completedAt).not.toBeNull();
    });

    it('dequeue skips excluded payload values and job ids', () => {
      repository.enqueue({ queue: 'test', payload: { role: 'steer' } });
      const skipped = repository.enqueue({ queue: 'test', payload: {} });
      const wanted = repository.enqueue({ queue: 'test', payload: {} });

      const claimed = repository.dequeue('test', 5, { path: '$.role', equals: 'steer' }, [
        skipped.id,
      ]);

      expect(claimed.map((job) => job.id)).toEqual([wanted.id]);
    });
  });
});
