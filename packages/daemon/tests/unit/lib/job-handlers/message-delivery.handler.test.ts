import { describe, expect, it, mock } from 'bun:test';
import type {
  DeliveryOutcome,
  MessageDeliverySession,
} from '../../../../src/lib/agent/message-delivery';
import { MessageDeliveryTerminalTurnError } from '../../../../src/lib/agent/message-delivery';
import type { DeliveryMetrics } from '../../../../src/lib/agent/message-delivery-metrics';
import {
  createMessageDeliveryHandler,
  type MessageDeliveryHandlerDeps,
} from '../../../../src/lib/job-handlers/message-delivery.handler';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway';
import { parkDeliveryJob } from '../../../../src/storage/repositories/job-delivery-parking';
import {
  type Job,
  type JobQueueRepository,
  jobQueueWrites,
} from '../../../../src/storage/repositories/job-queue-repository';
import type { Database as RawDatabase } from '../../../../src/storage/sqlite-compat';

import { createTestDb, createTestSession } from '../../../helpers/database';

const CHAT_PAYLOAD: Record<string, unknown> = {
  sessionId: 'sess-1',
  messageUuid: 'uuid-1',
  origin: 'chat',
};

const LEGACY_PAYLOAD: Record<string, unknown> = {
  sessionId: 'sess-1',
  messageUuid: 'uuid-1',
  origin: 'chat',
  role: 'steer',
  batchUuids: ['uuid-1', 'uuid-2'],
};

function makeJob(payload: Record<string, unknown>): Job {
  return { id: 'job-1', claimToken: 'claim-1', payload: { ...payload } } as unknown as Job;
}

class MockSession implements MessageDeliverySession {
  driveResult: DeliveryOutcome = { outcome: 'completed' };
  waitingForInput = false;
  driveCalls = 0;
  settleCalls: string[] = [];
  lastUuid?: string;

  async driveDeliveryTurn(
    messageUuid: string,
    _content: unknown,
    _parentToolUseId?: string | null,
    _alreadyConsumed?: boolean,
    _claimGuard?: () => boolean,
    _signal?: AbortSignal,
    _observer?: unknown
  ): Promise<DeliveryOutcome> {
    this.driveCalls++;
    this.lastUuid = messageUuid;
    return this.driveResult;
  }

  async settleSkippedDelivery(messageUuid: string): Promise<void> {
    this.settleCalls.push(messageUuid);
  }

  isWaitingForInput(): boolean {
    return this.waitingForInput;
  }
}

function makeHarness(
  extra: Partial<MessageDeliveryHandlerDeps> = {},
  payload: Record<string, unknown> = CHAT_PAYLOAD
) {
  const session = new MockSession();
  const jobQueue = {
    db: {} as RawDatabase,
    isClaimCurrent: mock((_id: string, _token: string | null) => true),
    requeueParked: mock(
      (_id: string, _runAt: number, _token: string | null) => ({ id: _id }) as Job
    ),
    requeueWaiting: mock(
      (_id: string, _runAt: number, _token: string | null) => ({ id: _id }) as Job
    ),
  };
  bindGateway(jobQueue.db, {
    call: async (_op: unknown, method: string, ...args: [string, number, string | null]) => {
      if (method === 'requeueWaiting') return jobQueue.requeueWaiting(...args);
      if (method !== 'park') throw new Error(`Unexpected parking command: ${method}`);
      return jobQueue.requeueParked(...args) !== null;
    },
  } as unknown as DbGateway);
  const getSession = mock(() => session);
  const getMessageContent = mock(() => ({ content: 'hello', sendStatus: 'enqueued' }));
  const isSessionArchived = mock(() => false);
  const metrics = {
    recordReclaimSkip: mock(() => {}),
  };
  const deps: MessageDeliveryHandlerDeps = {
    jobQueue: jobQueue as unknown as JobQueueRepository,
    getSession,
    getMessageContent,
    isSessionArchived,
    metrics: metrics as unknown as DeliveryMetrics,
    ...extra,
  };
  const handler = createMessageDeliveryHandler(deps);
  const job = makeJob(payload);
  return {
    handler,
    session,
    jobQueue,
    getSession,
    getMessageContent,
    isSessionArchived,
    metrics,
    job,
  };
}

describe('Delivery parking writer boundary', () => {
  it('the writer refuses parking without a claim token', async () => {
    const db = await createTestDb();
    try {
      const jobs = db.getJobQueueRepo();
      const queued = jobs.enqueue({ queue: 'message_delivery', payload: CHAT_PAYLOAD });
      const [job] = jobs.dequeue('message_delivery');
      expect(await db.gateway.call(parkDeliveryJob, 'park', job.id, Date.now() + 60000, null)).toBe(
        false
      );
      expect(jobs.getJob(queued.id)).toMatchObject({
        status: 'processing',
        claimToken: job.claimToken,
      });
      expect(jobs.getJob(queued.id)?.payload.__parkCount).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it.each(['cooldown', 'blocked', 'interrupted'] as const)(
    'returns stale_attempt if the writer rejects the %s parking fence',
    async (mode) => {
      const h = makeHarness(mode === 'cooldown' ? { getSessionCooldownRetryAt: () => 1000 } : {});
      h.jobQueue.requeueParked.mockImplementation(() => null);
      if (mode === 'blocked') h.session.driveResult = { outcome: 'blocked', retryAt: 1000 };
      if (mode === 'interrupted')
        h.session.driveDeliveryTurn = async () => {
          throw new Error('Interrupted by user');
        };
      expect(await h.handler(h.job, {})).toEqual({ outcome: 'stale_attempt' });
      expect(h.jobQueue.requeueParked).toHaveBeenCalledTimes(1);
      expect(h.session.settleCalls).toEqual([]);
    }
  );

  it.each(['no_network', 'no_provider'] as const)(
    'leaves the newer claim untouched when a %s wait loses ownership at the writer',
    async (reason) => {
      const db = await createTestDb();
      try {
        const jobs = db.getJobQueueRepo();
        jobs.enqueue({
          queue: 'message_delivery',
          payload: { ...CHAT_PAYLOAD, __parkCount: 3, __parkedSince: 100 },
        });
        const [job] = jobs.dequeue('message_delivery');
        const writer = db.gateway;
        let replacement: Job | null = null;
        bindGateway(jobs.db, {
          call: async (op: unknown, method: string, id: string, runAt: number, token: string) => {
            expect(replacement).toBeNull();
            expect(op).toBe(jobQueueWrites);
            expect(id).toBe(job.id);
            expect(method).toBe('requeueWaiting');
            expect(job.claimToken).toBe(token);
            jobs.requeue(job.id, 0, job.claimToken);
            [replacement] = jobs.dequeue('message_delivery');
            expect(replacement.claimToken).not.toBe(job.claimToken);
            return writer.call(jobQueueWrites, 'requeueWaiting', id, runAt, token);
          },
        } as unknown as DbGateway);
        const { handler, session } = makeHarness({
          jobQueue: jobs,
          getMessageContent: () => ({ content: 'hi', sendStatus: 'enqueued', inputKind: 'human' }),
          prepareHumanSend: async () => (reason === 'no_network' ? 'wait' : 'recovered'),
        });
        session.driveResult = { outcome: 'blocked', reason: 'no_provider', retryAt: 1000 };
        expect(await handler(job)).toEqual({ outcome: 'stale_attempt' });
        expect(replacement).toMatchObject({ status: 'processing', id: job.id });
        expect(jobs.getJob(job.id)).toEqual(replacement);
        expect(session.driveCalls).toBe(reason === 'no_network' ? 0 : 1);
        expect(session.settleCalls).toEqual([]);
      } finally {
        db.close();
      }
    }
  );

  it('does not park a newer claim acquired while the writer command is queued', async () => {
    const db = await createTestDb();
    const jobs = db.getJobQueueRepo();
    const queued = jobs.enqueue({ queue: 'message_delivery', payload: CHAT_PAYLOAD });
    const [old] = jobs.dequeue('message_delivery');
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const actual = db.gateway;
    bindGateway(jobs.db, {
      call: async (_op: unknown, method: string, ...args: [string, number, string | null]) => {
        if (method !== 'park') throw new Error('Unexpected command');
        enter();
        await held;
        return actual.call(parkDeliveryJob, 'park', ...args);
      },
    } as unknown as DbGateway);
    try {
      const { handler } = makeHarness({
        jobQueue: jobs,
        getSessionCooldownRetryAt: () => Date.now() + 60000,
      });
      const pending = handler(old, {});
      await entered;
      db.getDatabase()
        .prepare(
          "UPDATE job_queue SET payload = json_set(payload, '$.__claimToken', ?) WHERE id = ?"
        )
        .run('new-owner', queued.id);
      release();
      expect(await pending).toEqual({ outcome: 'stale_attempt' });
      expect(jobs.getJob(queued.id)).toMatchObject({
        status: 'processing',
        claimToken: 'new-owner',
        retryCount: 0,
      });
      expect(jobs.getJob(queued.id)?.payload.__parkCount).toBeUndefined();
    } finally {
      release();
      db.close();
    }
  });

  it('writer failure leaves the claim processing without an inline parking fallback', async () => {
    const db = await createTestDb();
    const jobs = db.getJobQueueRepo();
    const queued = jobs.enqueue({ queue: 'message_delivery', payload: CHAT_PAYLOAD });
    const [job] = jobs.dequeue('message_delivery');
    const writer = new DbGateway(':memory:', null, undefined, () => {
      throw new Error('parking writer unavailable');
    });
    bindGateway(jobs.db, writer);
    try {
      const { handler } = makeHarness({
        jobQueue: jobs,
        getSessionCooldownRetryAt: () => Date.now() + 60000,
      });
      await expect(handler(job, {})).rejects.toThrow('parking writer unavailable');
      expect(jobs.getJob(queued.id)).toMatchObject({
        status: 'processing',
        claimToken: job.claimToken,
        retryCount: 0,
      });
      expect(jobs.getJob(queued.id)?.payload.__parkCount).toBeUndefined();
    } finally {
      await writer.close();
      db.close();
    }
  });
});

describe('createMessageDeliveryHandler', () => {
  it('keeps interrupted unconsumed input retryable without spending an attempt', async () => {
    const db = await createTestDb();
    try {
      await db.createSession(createTestSession('sess-1'));
      const repo = db.getSDKMessageRepo();
      repo.saveUserMessage(
        'sess-1',
        {
          type: 'user',
          uuid: 'uuid-1',
          message: { role: 'user', content: 'hello' },
        },
        'enqueued'
      );
      const jobs = db.getJobQueueRepo();
      const queued = jobs.enqueue({
        queue: 'message_delivery',
        payload: CHAT_PAYLOAD,
        maxRetries: 1,
      });
      db.getDatabase()
        .prepare('UPDATE job_queue SET retry_count = max_retries WHERE id = ?')
        .run(queued.id);
      const [job] = jobs.dequeue('message_delivery', 1);
      const session = new MockSession();
      const handler = createMessageDeliveryHandler({
        jobQueue: jobs,
        getSession: async () => session,
        getMessageContent: (sessionId, uuid) => repo.getDeliveryContent(sessionId, uuid),
      });
      session.driveDeliveryTurn = async () => {
        throw new Error('Interrupted by user');
      };
      const result = await handler(job, {});
      expect(result).toMatchObject({ parked: 'user_interrupt', retryAt: expect.any(Number) });
      expect(jobs.getJob(job.id)).toMatchObject({ status: 'pending', retryCount: 1 });
      expect(repo.getDeliveryContent('sess-1', 'uuid-1')?.sendStatus).toBe('enqueued');
      expect(session.settleCalls).toEqual([]);
    } finally {
      db.close();
    }
  });

  describe('preflight gates', () => {
    it('throws on an unparseable payload before any other check runs', async () => {
      const { handler, jobQueue } = makeHarness();
      jobQueue.isClaimCurrent.mockImplementation(() => {
        throw new Error('must not run');
      });
      const bad = makeJob({ sessionId: 'sess-1' });
      await expect(handler(bad, {})).rejects.toThrow('message_delivery: invalid payload');
      expect(jobQueue.isClaimCurrent).not.toHaveBeenCalled();
    });

    it('returns stale_attempt for a stale claim before the archived/content checks', async () => {
      const { handler, jobQueue, isSessionArchived, getMessageContent, job } = makeHarness();
      jobQueue.isClaimCurrent.mockImplementation(() => false);
      const result = await handler(job, {});
      expect(result).toEqual({ outcome: 'stale_attempt' });
      expect(isSessionArchived).not.toHaveBeenCalled();
      expect(getMessageContent).not.toHaveBeenCalled();
    });

    it('parks the job until a restored cooldown expires instead of driving the turn', async () => {
      const retryAt = Date.now() + 60_000;
      const { handler, session, jobQueue, job } = makeHarness({
        getSessionCooldownRetryAt: () => retryAt,
      });
      const result = await handler(job, {});
      expect(result).toEqual({ parked: 'rate_limit_cooldown', retryAt });
      expect(jobQueue.requeueParked).toHaveBeenCalledWith('job-1', retryAt, 'claim-1');
      expect(session.driveCalls).toBe(0);
    });

    it('a human message skips the cooldown park and is watched once delivered', async () => {
      const watched: string[] = [];
      const prepared: string[] = [];
      const { handler, session, jobQueue, job } = makeHarness({
        getSessionCooldownRetryAt: () => Date.now() + 60_000,
        getMessageContent: () => ({ content: 'hi', sendStatus: 'enqueued', inputKind: 'human' }),
        prepareHumanSend: async (sessionId) => {
          prepared.push(sessionId);
          return 'recovered';
        },
        watchHumanSend: (_sessionId, uuid) => watched.push(uuid),
      });
      expect(await handler(job, {})).toEqual({ outcome: 'completed' });
      expect(prepared).toEqual(['sess-1']);
      expect(session.driveCalls).toBe(1);
      expect(watched).toEqual(['uuid-1']);
      expect(jobQueue.requeueParked).not.toHaveBeenCalled();
    });

    it('a human message waits without spending the park budget when there is no network', async () => {
      const { handler, session, jobQueue, job } = makeHarness({
        getMessageContent: () => ({ content: 'hi', sendStatus: 'enqueued', inputKind: 'human' }),
        prepareHumanSend: async () => 'wait',
      });
      expect(await handler(job, {})).toMatchObject({ parked: 'no_network' });
      expect(session.driveCalls).toBe(0);
      expect(jobQueue.requeueParked).not.toHaveBeenCalled();
    });

    it('watches a human message a retried job finds consumed', async () => {
      const watched: string[] = [];
      const { handler, session, job } = makeHarness({
        getMessageContent: () => ({ content: 'hi', sendStatus: 'consumed', inputKind: 'human' }),
        watchHumanSend: (_sessionId, uuid) => watched.push(uuid),
      });
      expect(await handler(job, {})).toEqual({ outcome: 'completed' });
      expect(watched).toEqual(['uuid-1']);
      expect(session.driveCalls).toBe(0);
    });

    it('a system message keeps its gates and never starts recovery', async () => {
      const prepared: string[] = [];
      const { handler, session, job } = makeHarness({
        getSessionCooldownRetryAt: () => Date.now() + 60_000,
        prepareHumanSend: async (sessionId) => {
          prepared.push(sessionId);
          return 'deliver';
        },
      });
      expect(await handler(job, {})).toMatchObject({ parked: 'rate_limit_cooldown' });
      expect(prepared).toEqual([]);
      expect(session.driveCalls).toBe(0);
    });

    it('returns stale_attempt when the claim expires before parking for a cooldown', async () => {
      const { handler, jobQueue, job } = makeHarness({
        getSessionCooldownRetryAt: () => Date.now() + 60_000,
      });
      let claimChecks = 0;
      jobQueue.isClaimCurrent.mockImplementation(() => {
        claimChecks++;
        return claimChecks === 1;
      });
      const result = await handler(job, {});
      expect(result).toEqual({ outcome: 'stale_attempt' });
      expect(jobQueue.requeueParked).not.toHaveBeenCalled();
    });

    it('proceeds to drive the turn when no restored cooldown is reported', async () => {
      const { handler, session, jobQueue, job } = makeHarness({
        getSessionCooldownRetryAt: () => null,
      });
      const result = await handler(job, {});
      expect(result).toEqual({ outcome: 'completed' });
      expect(jobQueue.requeueParked).not.toHaveBeenCalled();
      expect(session.driveCalls).toBe(1);
    });

    it('re-checks the claim after content loads before driving a turn', async () => {
      const { handler, session, jobQueue, getMessageContent, job } = makeHarness();
      let claimChecks = 0;
      jobQueue.isClaimCurrent.mockImplementation(() => {
        claimChecks++;
        return claimChecks === 1;
      });
      const result = await handler(job, {});
      expect(result).toEqual({ outcome: 'stale_attempt' });
      expect(getMessageContent).toHaveBeenCalled();
      expect(session.driveCalls).toBe(0);
    });

    it('throws when the session is missing', async () => {
      const { handler, getSession, job } = makeHarness();
      getSession.mockImplementation(() => null);
      await expect(handler(job, {})).rejects.toThrow('message_delivery: session sess-1 not found');
    });

    it('settles as no_content and records the reclaim skip when content is missing', async () => {
      const { handler, getMessageContent, session, metrics, job } = makeHarness();
      getMessageContent.mockImplementation(() => null);
      const result = await handler(job, {});
      expect(result).toEqual({ outcome: 'no_content' });
      expect(metrics.recordReclaimSkip).toHaveBeenCalledWith('noContent');
      expect(session.settleCalls).toEqual(['uuid-1']);
    });

    it('marks the message failed and settles for an archived session', async () => {
      const markFailedSpy = mock(async (_sessionId: string, uuid: string) => `db-${uuid}`);
      const publishSpy = mock(async () => {});
      const { handler, session, isSessionArchived, job } = makeHarness(
        { markDeliveryFailed: markFailedSpy, publishStatusChanged: publishSpy },
        CHAT_PAYLOAD
      );
      isSessionArchived.mockImplementation(() => true);
      const result = await handler(job, {});
      expect(result).toEqual({ outcome: 'archived' });
      expect(markFailedSpy).toHaveBeenCalledWith('sess-1', 'uuid-1');
      expect(publishSpy).toHaveBeenCalledWith('sess-1', ['db-uuid-1']);
      expect(session.settleCalls).toEqual(['uuid-1']);
    });
  });

  describe('unknown payload fields are ignorable (pre-FIFO queued jobs)', () => {
    it('a legacy payload carrying role and batchUuids parses and drives the turn', async () => {
      const { handler, session, job } = makeHarness({}, LEGACY_PAYLOAD);
      const result = await handler(job, {});
      expect(result).toEqual({ outcome: 'completed' });
      expect(session.driveCalls).toBe(1);
      expect(session.lastUuid).toBe('uuid-1');
    });
  });

  describe('sendStatus gates', () => {
    it('a consumed row returns completed without driving', async () => {
      const { handler, session, getMessageContent, job } = makeHarness();
      getMessageContent.mockImplementation(() => ({ content: 'hello', sendStatus: 'consumed' }));
      const result = await handler(job, {});
      expect(result).toEqual({ outcome: 'completed' });
      expect(session.driveCalls).toBe(0);
      expect(session.settleCalls).toEqual([]);
    });

    it('a deferred row settles as skipped', async () => {
      const { handler, session, getMessageContent, job } = makeHarness();
      getMessageContent.mockImplementation(() => ({ content: 'x', sendStatus: 'deferred' }));
      const result = await handler(job, {});
      expect(result).toEqual({ outcome: 'skipped', sendStatus: 'deferred' });
      expect(session.settleCalls).toEqual(['uuid-1']);
      expect(session.driveCalls).toBe(0);
    });

    it('a failed row settles as skipped', async () => {
      const { handler, session, getMessageContent, job } = makeHarness();
      getMessageContent.mockImplementation(() => ({ content: 'x', sendStatus: 'failed' }));
      const result = await handler(job, {});
      expect(result).toEqual({ outcome: 'skipped', sendStatus: 'failed' });
      expect(session.settleCalls).toEqual(['uuid-1']);
      expect(session.driveCalls).toBe(0);
    });

    it('a submitted row is still admitted', async () => {
      const { handler, session, getMessageContent, job } = makeHarness();
      getMessageContent.mockImplementation(() => ({ content: 'hello', sendStatus: 'submitted' }));
      const result = await handler(job, {});
      expect(result).toEqual({ outcome: 'completed' });
      expect(session.driveCalls).toBe(1);
      expect(session.settleCalls).toEqual([]);
    });
  });

  describe('drive outcome → requeue', () => {
    it('blocked parks at the session retryAt', async () => {
      const { handler, session, jobQueue, job } = makeHarness();
      session.driveResult = { outcome: 'blocked', retryAt: 1234 };
      const result = await handler(job, {});
      expect(result).toEqual({ parked: 'sdk_resume_choice', retryAt: 1234 });
      expect(jobQueue.requeueParked).toHaveBeenCalledWith('job-1', 1234, 'claim-1');
      expect(session.settleCalls).toEqual([]);
    });

    it('aborted settles and does not requeue', async () => {
      const { handler, session, job } = makeHarness();
      session.driveResult = { outcome: 'aborted' };
      const result = await handler(job, {});
      expect(result).toEqual({ outcome: 'aborted' });
      expect(session.settleCalls).toEqual(['uuid-1']);
    });

    it('completed returns completed and does not settle', async () => {
      const { handler, session, jobQueue, job } = makeHarness();
      const result = await handler(job, {});
      expect(result).toEqual({ outcome: 'completed' });
      expect(jobQueue.requeueParked).not.toHaveBeenCalled();
      expect(session.settleCalls).toEqual([]);
    });
  });

  describe('park budget', () => {
    const EXHAUSTED_PARKS = 360;

    it('keeps a message with no provider waiting past the park budget', async () => {
      const { handler, session, jobQueue, job } = makeHarness();
      const retryAt = Date.now() + 30_000;
      session.driveResult = { outcome: 'blocked', retryAt, reason: 'no_provider' };
      job.payload.__parkCount = EXHAUSTED_PARKS;

      expect(await handler(job, {})).toEqual({ parked: 'no_provider', retryAt });
      expect(jobQueue.requeueWaiting).toHaveBeenCalledWith('job-1', retryAt, 'claim-1');
      expect(jobQueue.requeueParked).not.toHaveBeenCalled();
    });

    it('dead-letters a blocked requeue once the park count is exhausted', async () => {
      const { handler, session, jobQueue, job } = makeHarness();
      session.driveResult = { outcome: 'blocked', retryAt: Date.now() + 5000 };
      job.payload.__parkCount = EXHAUSTED_PARKS;
      await expect(handler(job, { signal: new AbortController().signal })).rejects.toThrow(
        MessageDeliveryTerminalTurnError
      );
      expect(jobQueue.requeueParked).not.toHaveBeenCalled();
    });

    it('dead-letters a blocked requeue once the parked window is exhausted', async () => {
      const { handler, session, jobQueue, job } = makeHarness();
      session.driveResult = { outcome: 'blocked', retryAt: Date.now() + 5000 };
      job.payload.__parkCount = 1;
      job.payload.__parkedSince = Date.now() - 31 * 60_000;
      await expect(handler(job, { signal: new AbortController().signal })).rejects.toThrow(
        MessageDeliveryTerminalTurnError
      );
      expect(jobQueue.requeueParked).not.toHaveBeenCalled();
    });

    it('dead-letters an interrupted delivery once the park budget is exhausted', async () => {
      const { handler, session, jobQueue, job } = makeHarness();
      session.driveDeliveryTurn = async () => {
        throw new Error('Interrupted by user');
      };
      job.payload.__parkCount = EXHAUSTED_PARKS;
      await expect(handler(job, { signal: new AbortController().signal })).rejects.toThrow(
        MessageDeliveryTerminalTurnError
      );
      expect(jobQueue.requeueParked).not.toHaveBeenCalled();
    });

    it('dead-letters a cooldown hold once the park budget is exhausted', async () => {
      const { handler, session, jobQueue, job } = makeHarness({
        getSessionCooldownRetryAt: () => Date.now() + 60_000,
      });
      job.payload.__parkCount = EXHAUSTED_PARKS;
      await expect(handler(job, { signal: new AbortController().signal })).rejects.toThrow(
        MessageDeliveryTerminalTurnError
      );
      expect(jobQueue.requeueParked).not.toHaveBeenCalled();
      expect(session.driveCalls).toBe(0);
    });

    it('still parks while the budget has room', async () => {
      const { handler, session, jobQueue, job } = makeHarness();
      session.driveResult = { outcome: 'blocked', retryAt: 4321 };
      job.payload.__parkCount = EXHAUSTED_PARKS - 1;
      const result = await handler(job, { signal: new AbortController().signal });
      expect(result).toEqual({ parked: 'sdk_resume_choice', retryAt: 4321 });
      expect(jobQueue.requeueParked).toHaveBeenCalledWith('job-1', 4321, 'claim-1');
    });
  });
});
