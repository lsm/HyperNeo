import { hyperneoWorkStatus } from '../../../../src/lib/drivers/hyperneo-adapter';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createScheduleDelivery } from '../../../../src/lib/scheduler/session-schedule-delivery';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules';
import { z } from 'zod';
import { createSessionScheduleFire } from '../../../../src/lib/scheduler/session-schedule-fire';
import { createOperationRegistry, defineOperation } from '../../../../src/lib/operations/registry';
import { createTestDb, createTestSession } from '../../../helpers/database';

let db: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  db = await createTestDb();
  await db.createSession(createTestSession('recipient'));
});
afterEach(() => db.close());

describe('createScheduleDelivery', () => {
  test('root Neo is an available schedule target even though work discovery excludes it', async () => {
    await db.createSession(createTestSession('neo:root'));
    const delivery = createScheduleDelivery(db, () => createOperationRegistry([]));
    expect(await delivery.status({ adapter: 'hyperneo', id: 'neo:root' })).toBe('done');
    db.getDatabase()
      .prepare('UPDATE sessions SET processing_state = ? WHERE id = ?')
      .run(JSON.stringify({ status: 'processing' }), 'neo:root');
    expect(await delivery.status({ adapter: 'hyperneo', id: 'neo:root' })).toBe('running');
    await db.updateSession('neo:root', { status: 'archived' });
    expect(await delivery.status({ adapter: 'hyperneo', id: 'neo:root' })).toBe('not_open');
  });
  test('enqueue rejection rolls back the note and wake receipt and allows a clean retry', async () => {
    const scheduler = new SessionScheduler(db.getDatabase(), db.getJobQueueRepo());
    const row = scheduler.create({
      target: { adapter: 'hyperneo', id: 'recipient' },
      sourceKind: 'reminder',
      sourceId: 'release',
      note: 'Check release',
      nudgeEvery: 1,
      cadence: { kind: 'every', everyMs: 60000 },
      createdBySession: null,
    });
    const messageId = `schedule:${row.id}:${row.nextRunAt}`;
    const delivery = createScheduleDelivery(db, () => createOperationRegistry([]));
    const update = { previousNote: row.note, note: 'Pending review', title: 'Check release' };
    const send = () => delivery.deliver(row, messageId, 'Check release', undefined, update);
    const raw = db.getDatabase();
    raw.exec(`CREATE TRIGGER reject_scheduled_mail BEFORE INSERT ON job_queue
      WHEN NEW.queue = 'mailbox' BEGIN SELECT RAISE(ABORT, 'synthetic queue unavailable'); END`);
    await expect(send()).rejects.toThrow('synthetic queue unavailable');
    expect(scheduler.repo.get(row.id)?.note).toBe(row.note);
    const wake = () =>
      raw
        .prepare('SELECT * FROM session_schedule_wakes WHERE session_id = ? AND message_id = ?')
        .get('recipient', messageId);
    expect(wake()).toBeFalsy();
    expect(db.getJobQueueRepo().listActiveByPayload('mailbox', { messageUuid: messageId })).toEqual(
      []
    );
    raw.exec('DROP TRIGGER reject_scheduled_mail');
    await send();
    expect(scheduler.repo.get(row.id)?.note).toBe(update.note);
    expect(wake()).toBeTruthy();
    expect(
      db.getJobQueueRepo().listActiveByPayload('mailbox', { messageUuid: messageId })
    ).toHaveLength(1);
  });

  test('concurrent retries enqueue one daemon note with verifiable wake metadata', async () => {
    const scheduler = new SessionScheduler(db.getDatabase(), db.getJobQueueRepo());
    const row = scheduler.create({
      target: { adapter: 'hyperneo', id: 'recipient' },
      sourceKind: 'reminder',
      sourceId: 'release',
      note: 'Check release',
      nudgeEvery: 1,
      cadence: { kind: 'every', everyMs: 60000 },
      createdBySession: null,
    });
    const delivery = createScheduleDelivery(db, () => createOperationRegistry([]));
    const messageId = `schedule:${row.id}:${row.nextRunAt}`;
    await Promise.all([
      delivery.deliver(row, messageId, 'Check release'),
      delivery.deliver(row, messageId, 'Check release'),
    ]);
    const messages = db
      .getJobQueueRepo()
      .listActiveByPayload('mailbox', { 'to.sessionId': 'recipient', messageUuid: messageId });
    expect(messages).toHaveLength(1);
    expect(messages[0].payload).toMatchObject({
      origin: expect.stringContaining('scheduled_wake:'),
      message: {
        inputKind: 'system',
        message: { content: '<daemon-note kind="scheduled_wake">\nCheck release\n</daemon-note>' },
      },
    });
    const wake = db
      .getDatabase()
      .prepare(
        'SELECT metadata_json AS metadata FROM session_schedule_wakes WHERE session_id = ? AND message_id = ?'
      )
      .get('recipient', messageId) as { metadata: string };
    expect(JSON.parse(wake.metadata)).toEqual({
      scheduleId: row.id,
      sourceKind: 'reminder',
      sourceId: 'release',
      title: 'Check release',
    });
  });
});

describe('Neo schedule target lifecycle', () => {
  const target = { adapter: 'hyperneo', id: 'neo:root' };
  const create = () => {
    const scheduler = new SessionScheduler(db.getDatabase(), db.getJobQueueRepo());
    const row = scheduler.create(
      {
        target,
        sourceKind: 'reminder',
        sourceId: 'neo-check',
        note: 'Check the goal',
        nudgeEvery: 1,
        cadence: { kind: 'every', everyMs: 60000 },
        createdBySession: null,
      },
      Date.now() - 60000
    );
    const delivery = createScheduleDelivery(db, () => createOperationRegistry([]));
    const handler = createSessionScheduleFire({ scheduler, ...delivery });
    const mail = () =>
      db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': target.id });
    return { scheduler, row, delivery, handler, mail };
  };

  test.each(['{', 'null', '{"status":7}'])(
    'unreadable processing state %s does not strand an open Neo wake',
    async (processingState) => {
      await db.createSession(createTestSession(target.id));
      db.getDatabase()
        .prepare('UPDATE sessions SET processing_state = ? WHERE id = ?')
        .run(processingState, target.id);
      const { scheduler, row, delivery, handler, mail } = create();
      expect(await delivery.status(target)).toBe('done');
      expect(await handler(db.getJobQueueRepo().getJob(row.pendingJobId!)!)).toEqual({
        outcome: 'fired',
      });
      expect(scheduler.repo.get(row.id)).toMatchObject({
        status: 'active',
        lastOutcome: 'fired',
        pendingJobId: expect.any(String),
      });
      expect(mail()).toHaveLength(1);
    }
  );

  test.each([
    ['missing', 'not_found'],
    ['ended', 'not_open'],
    ['archived', 'not_open'],
  ] as const)('%s Neo finishes target_gone instead of skipping busy', async (status, expected) => {
    if (status !== 'missing') await db.createSession({ ...createTestSession(target.id), status });
    const { scheduler, row, delivery, handler, mail } = create();
    expect(await delivery.status(target)).toBe(expected);
    await handler(db.getJobQueueRepo().getJob(row.pendingJobId!)!);
    expect(scheduler.repo.get(row.id)).toMatchObject({
      status: 'done',
      lastOutcome: 'target_gone',
      pendingJobId: null,
      nextRunAt: null,
      lastMessageId: null,
    });
    expect(mail()).toEqual([]);
  });

  test('open interrupted Neo remains active and can fire after returning to idle', async () => {
    await db.createSession(createTestSession(target.id));
    const state = (status: string) =>
      db
        .getDatabase()
        .prepare('UPDATE sessions SET processing_state = ? WHERE id = ?')
        .run(JSON.stringify({ status, reason: 'user' }), target.id);
    state('interrupted');
    const { scheduler, row, delivery, handler, mail } = create();
    expect(await delivery.status(target)).toBe('stopped');
    await handler(db.getJobQueueRepo().getJob(row.pendingJobId!)!);
    const next = scheduler.repo.get(row.id)!;
    expect(next).toMatchObject({
      status: 'active',
      lastOutcome: 'skipped_busy',
      dueCount: 0,
      pendingJobId: expect.any(String),
    });
    expect(mail()).toEqual([]);
    state('idle');
    expect(await delivery.status(target)).toBe('done');
    const clock = spyOn(Date, 'now').mockReturnValue(next.nextRunAt!);
    try {
      await handler(db.getJobQueueRepo().getJob(next.pendingJobId!)!);
      expect(scheduler.repo.get(row.id)).toMatchObject({
        status: 'active',
        lastOutcome: 'fired',
        dueCount: 0,
      });
      expect(mail()).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  test('Neo closed after the status check is rejected at delivery time', async () => {
    await db.createSession(createTestSession(target.id));
    const { scheduler, row, handler, mail } = create();
    scheduler.registerSource({
      kind: 'reminder',
      facts: async () => {
        await db.updateSession(target.id, { status: 'ended' });
        return { digest: 'changed', summary: 'Check the goal' };
      },
      message: (_id, change) => change.summary,
    });
    await handler(db.getJobQueueRepo().getJob(row.pendingJobId!)!);
    expect(scheduler.repo.get(row.id)).toMatchObject({
      status: 'done',
      lastOutcome: 'target_gone',
      lastMessageId: null,
    });
    expect(mail()).toEqual([]);
  });
});

describe('schedule target lifecycle and external delivery', () => {
  const create = (adapter = 'hyperneo', overdueMs = 0) => {
    const scheduler = new SessionScheduler(db.getDatabase(), db.getJobQueueRepo());
    const row = scheduler.create(
      {
        target: { adapter, id: 'recipient' },
        sourceKind: 'reminder',
        sourceId: 'release',
        note: 'Check release',
        nudgeEvery: 1,
        cadence: { kind: 'every', everyMs: 60000 },
        createdBySession: null,
      },
      Date.now() - 60000 - overdueMs
    );
    return { scheduler, row, job: db.getJobQueueRepo().getJob(row.pendingJobId!)! };
  };
  test.each([15000, 120000, 135000])(
    'keeps the next interval aligned when a reminder finishes %i ms late',
    async (late) => {
      const { scheduler, row, job } = create();
      const due = row.nextRunAt!;
      const clock = spyOn(Date, 'now').mockReturnValue(due + late);
      try {
        const sent: string[] = [];
        const fire = createSessionScheduleFire({
          scheduler,
          status: async () => 'done',
          deliver: async (_, id) => {
            sent.push(id);
          },
        });
        expect(await fire(job)).toEqual({ outcome: 'fired' });
        expect(sent).toEqual([`schedule:${row.id}:${due}`]);
        const next = scheduler.repo.get(row.id)!;
        const expected = due + (late < 60000 ? 60000 : 180000);
        expect(next.nextRunAt).toBe(expected);
        expect(db.getJobQueueRepo().getJob(next.pendingJobId!)!.runAt).toBe(expected);
      } finally {
        clock.mockRestore();
      }
    }
  );
  test.each([
    ['permission prompt', { adapter: 'claude-desktop', question: undefined, sends: false }],
    [
      'turn-ended question',
      {
        adapter: 'claude-desktop',
        question: { text: 'Continue?', actions: ['Yes', 'Wait'] },
        sends: true,
      },
    ],
    [
      'native question',
      {
        adapter: 'copilot-cli',
        question: { text: 'Continue?', actions: ['Yes', 'Wait'], answerInApp: true },
        sends: false,
      },
    ],
  ] as const)('scheduled reminders respect a %s', async (_label, { adapter, question, sends }) => {
    const { scheduler, row, job } = create(adapter);
    const received: string[] = [];
    const registry = createOperationRegistry([
      defineOperation({
        name: 'work.status',
        description: 'Question or permission prompt',
        inputSchema: z.unknown(),
        resultSchema: z.unknown(),
        execute: async () => ({
          ok: true,
          value: {
            status: 'needs_you',
            ...(question ? { turnQuestion: question } : {}),
          },
        }),
      }),
      defineOperation({
        name: 'work.send',
        description: 'Scheduled native inbox',
        inputSchema: z.object({ message: z.string() }),
        resultSchema: z.unknown(),
        execute: async (input) => {
          received.push(input.message);
          return { ok: true, value: { delivered: true } };
        },
      }),
    ]);
    const result = await createSessionScheduleFire({
      scheduler,
      ...createScheduleDelivery(db, () => registry),
    })(job);
    expect(result.outcome).toBe(sends ? 'fired' : 'skipped_needs_you');
    expect(scheduler.repo.get(row.id)?.lastOutcome).toBe(result.outcome);
    expect(received).toHaveLength(sends ? 1 : 0);
    if (sends) expect(received[0]).toContain('Check release');
  });
  test.each(['not_found', 'not_open', 'stopped'] as const)(
    '%s completes the schedule instead of retrying or reporting fired',
    async (reason) => {
      const { scheduler, row, job } = create();
      if (reason === 'stopped') await db.updateSession('recipient', { status: 'archived' });
      const registry = createOperationRegistry([
        defineOperation({
          name: 'work.status',
          description: 'Test target status',
          inputSchema: z.unknown(),
          resultSchema: z.unknown(),
          execute: async () =>
            reason === 'stopped'
              ? { ok: true, value: { status: reason } }
              : { ok: false, reason, detail: 'Target closed' },
        }),
      ]);
      await createSessionScheduleFire({ scheduler, ...createScheduleDelivery(db, () => registry) })(
        job
      );
      expect(scheduler.repo.get(row.id)).toMatchObject({
        status: 'done',
        lastOutcome: 'target_gone',
        pendingJobId: null,
      });
      expect(
        db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': row.target.id })
      ).toEqual([]);
    }
  );
  test('an interrupted open session skips one due run and can fire when idle again', async () => {
    const { scheduler, row, job } = create();
    const setState = (status: string) =>
      db
        .getDatabase()
        .prepare('UPDATE sessions SET processing_state = ? WHERE id = ?')
        .run(JSON.stringify({ status, reason: 'user' }), 'recipient');
    setState('interrupted');
    const registry = createOperationRegistry([
      defineOperation({
        name: 'work.status',
        description: 'Real HyperNeo status projection',
        inputSchema: z.unknown(),
        resultSchema: z.unknown(),
        execute: async () => {
          const session = db.getSession('recipient')!;
          return {
            ok: true,
            value: {
              status: hyperneoWorkStatus(
                session.status,
                JSON.parse(session.processingState ?? '{}').status ?? null
              ),
            },
          };
        },
      }),
    ]);
    const handler = createSessionScheduleFire({
      scheduler,
      ...createScheduleDelivery(db, () => registry),
    });
    await handler(job);
    const next = scheduler.repo.get(row.id)!;
    expect(next).toMatchObject({ status: 'active', lastOutcome: 'skipped_busy', dueCount: 0 });
    expect(next.nextRunAt).toBeGreaterThan(Date.now());
    expect(
      db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': row.target.id })
    ).toEqual([]);
    setState('idle');
    const clock = spyOn(Date, 'now').mockReturnValue(next.nextRunAt!);
    try {
      await handler(db.getJobQueueRepo().getJob(next.pendingJobId!)!);
      expect(scheduler.repo.get(row.id)).toMatchObject({
        status: 'active',
        lastOutcome: 'fired',
        dueCount: 0,
      });
      expect(
        db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': row.target.id })
      ).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });
  test('archival during source lookup completes without a mailbox delivery', async () => {
    const { scheduler, row, job } = create();
    scheduler.registerSource({
      kind: 'reminder',
      facts: async () => {
        await db.updateSession('recipient', { status: 'archived' });
        return { digest: 'reminder', summary: 'Check release' };
      },
      message: (_id, change) => change.summary,
    });
    const delivery = createScheduleDelivery(db, () => createOperationRegistry([]));
    await createSessionScheduleFire({
      scheduler,
      status: async () => 'done',
      deliver: delivery.deliver,
    })(job);
    expect(scheduler.repo.get(row.id)).toMatchObject({
      status: 'done',
      lastOutcome: 'target_gone',
    });
    expect(
      db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': row.target.id })
    ).toEqual([]);
  });
  const retryExternalSend = async (mode: 'original' | 'recovered') => {
    const { scheduler, row, job } = create('external', 300_000);
    const received: string[] = [];
    const registry = createOperationRegistry([
      defineOperation({
        name: 'work.send',
        description: 'Test external inbox',
        inputSchema: z.object({ message: z.string() }),
        resultSchema: z.unknown(),
        execute: async (input) => {
          received.push(input.message);
          return { ok: true, value: { delivered: true } };
        },
      }),
    ]);
    const messageId = `schedule:${row.id}:${row.nextRunAt}`;
    await createScheduleDelivery(db, () => registry).deliver(row, messageId, 'Check release');
    const jobs = db.getJobQueueRepo();
    const restartedScheduler = new SessionScheduler(db.getDatabase(), jobs);
    let retry = job;
    if (mode === 'recovered') {
      jobs.deleteJob(job.id);
      const now = Date.now();
      expect(restartedScheduler.recover(now)).toBe(1);
      expect(restartedScheduler.recover(now)).toBe(0);
      retry = jobs.getJob(restartedScheduler.repo.get(row.id)!.pendingJobId!)!;
      expect(retry.id).not.toBe(job.id);
      expect(retry.runAt).toBe(now);
    }
    const restarted = createScheduleDelivery(db, () => registry);
    await createSessionScheduleFire({
      scheduler: restartedScheduler,
      status: async () => 'done',
      deliver: restarted.deliver,
    })(retry);
    expect(scheduler.repo.listRuns(row.id, 2)).toMatchObject([
      { dueAt: row.nextRunAt, outcome: 'skipped_delivery_unconfirmed' },
    ]);
    expect(received).toHaveLength(1);
    expect(scheduler.repo.get(row.id)).toMatchObject({
      lastOutcome: 'skipped_delivery_unconfirmed',
      lastMessageId: messageId,
      dueCount: 0,
      factsDigest: null,
    });
  };
  test('a retry after an external send cannot deliver the same occurrence again or claim it fired', () =>
    retryExternalSend('original'));
  test('recovering a lost overdue job cannot repeat an external send or claim it fired', () =>
    retryExternalSend('recovered'));
  test('a one-shot reminder retries a send that provably did not go out, and then is done', async () => {
    const scheduler = new SessionScheduler(db.getDatabase(), db.getJobQueueRepo());
    const row = scheduler.create({
      target: { adapter: 'codex-desktop', id: 'recipient' },
      sourceKind: 'reminder',
      sourceId: 'venue',
      note: 'Call the venue',
      nudgeEvery: 1,
      cadence: { kind: 'once', at: Date.now() + 60_000 },
      createdBySession: null,
    });
    scheduler.registerSource({
      kind: 'reminder',
      facts: async () => ({ digest: 'venue', summary: 'Call the venue' }),
      message: (_id, change) => change.summary,
    });
    const accepted: string[] = [];
    let attempts = 0;
    const registry = createOperationRegistry([
      defineOperation({
        name: 'work.send',
        description: 'Synthetic send that first fails before submission',
        inputSchema: z.object({ message: z.string() }),
        resultSchema: z.unknown(),
        execute: async (input) => {
          if (++attempts === 1)
            return {
              ok: false,
              reason: 'not_delivered',
              detail: 'loaded thread list unavailable',
              notSent: true,
            };
          accepted.push(input.message);
          return { ok: true, value: { delivered: true } };
        },
      }),
    ]);
    const job = db.getJobQueueRepo().getJob(row.pendingJobId!)!;
    const fire = () =>
      createSessionScheduleFire({
        scheduler,
        status: async () => 'done',
        deliver: createScheduleDelivery(db, () => registry).deliver,
      })(job);

    await expect(fire()).rejects.toThrow('loaded thread list unavailable');
    expect(await fire()).toEqual({ outcome: 'fired' });

    expect(attempts).toBe(2);
    expect(accepted).toHaveLength(1);
    expect(scheduler.repo.get(row.id)).toMatchObject({
      status: 'done',
      lastOutcome: 'fired',
      pendingJobId: null,
    });
  });
  test('a one-shot reminder whose send may have gone out without a receipt ends without resending', async () => {
    const scheduler = new SessionScheduler(db.getDatabase(), db.getJobQueueRepo());
    const row = scheduler.create({
      target: { adapter: 'codex-desktop', id: 'recipient' },
      sourceKind: 'reminder',
      sourceId: 'venue',
      note: 'Call the venue',
      nudgeEvery: 1,
      cadence: { kind: 'once', at: Date.now() + 60_000 },
      createdBySession: null,
    });
    scheduler.registerSource({
      kind: 'reminder',
      facts: async () => ({ digest: 'venue', summary: 'Call the venue' }),
      message: (_id, change) => change.summary,
    });
    let attempts = 0;
    const registry = createOperationRegistry([
      defineOperation({
        name: 'work.send',
        description: 'Synthetic send whose outcome is unknown',
        inputSchema: z.object({ message: z.string() }),
        resultSchema: z.unknown(),
        execute: async () => {
          attempts++;
          return { ok: false, reason: 'unreachable', detail: 'remote daemon timed out' };
        },
      }),
    ]);
    const job = db.getJobQueueRepo().getJob(row.pendingJobId!)!;
    const fire = () =>
      createSessionScheduleFire({
        scheduler,
        status: async () => 'done',
        deliver: createScheduleDelivery(db, () => registry).deliver,
      })(job);

    await expect(fire()).rejects.toThrow('remote daemon timed out');
    expect(await fire()).toEqual({ outcome: 'skipped_delivery_unconfirmed' });

    expect(attempts).toBe(1);
    expect(scheduler.repo.get(row.id)).toMatchObject({
      status: 'done',
      lastOutcome: 'skipped_delivery_unconfirmed',
      pendingJobId: null,
      nextRunAt: null,
    });
  });
  test('a one-shot reminder whose external send is acknowledged late is sent once and then done', async () => {
    const scheduler = new SessionScheduler(db.getDatabase(), db.getJobQueueRepo());
    const row = scheduler.create({
      target: { adapter: 'claude-desktop', id: 'recipient' },
      sourceKind: 'reminder',
      sourceId: 'venue',
      note: 'Call the venue',
      nudgeEvery: 1,
      cadence: { kind: 'once', at: Date.now() + 60_000 },
      createdBySession: null,
    });
    scheduler.registerSource({
      kind: 'reminder',
      facts: async () => ({ digest: 'venue', summary: 'Call the venue' }),
      message: (_id, change) => change.summary,
    });
    const receipt = { executionId: 'execution', inputId: 'input' };
    const sent: string[] = [];
    const checked: unknown[] = [];
    let evidence: Record<string, unknown> = { receipt, state: 'pending' };
    const registry = createOperationRegistry([
      defineOperation({
        name: 'work.send',
        description: 'Synthetic send whose acknowledgment is delayed',
        inputSchema: z.object({ message: z.string() }),
        resultSchema: z.unknown(),
        execute: async (input) => {
          sent.push(input.message);
          return { ok: true, value: { delivered: false, unconfirmed: true, receipt } };
        },
      }),
      defineOperation({
        name: 'work.status',
        description: 'Synthetic receipt evidence',
        inputSchema: z.object({ receipt: z.unknown().optional() }),
        resultSchema: z.unknown(),
        execute: async (input) => {
          checked.push(input.receipt);
          return { ok: true, value: { status: 'done', inputEvidence: evidence } };
        },
      }),
    ]);
    const fire = () =>
      createSessionScheduleFire({
        scheduler,
        status: async () => 'done',
        deliver: createScheduleDelivery(db, () => registry).deliver,
      })(db.getJobQueueRepo().getJob(scheduler.repo.get(row.id)!.pendingJobId!)!);

    expect(await fire()).toEqual({ outcome: 'skipped_delivery_unconfirmed' });
    expect(await fire()).toEqual({ outcome: 'skipped_delivery_unconfirmed' });
    expect(scheduler.repo.get(row.id)?.status).toBe('active');
    evidence = { receipt, state: 'pending', transcriptState: 'accepted' };
    expect(await fire()).toEqual({ outcome: 'fired' });

    expect(sent).toHaveLength(1);
    expect(checked).toEqual([receipt, receipt]);
    expect(scheduler.repo.get(row.id)).toMatchObject({
      status: 'done',
      lastOutcome: 'fired',
      pendingJobId: null,
    });
  });
  test.each(['codex-desktop', 'claude-desktop', 'claude-code'])(
    'a durably queued %s wake advances its source baseline once',
    async (adapter) => {
      const { scheduler, row, job } = create(adapter);
      let sends = 0;
      scheduler.registerSource({
        kind: 'reminder',
        facts: async () => ({ digest: 'reminder', summary: 'Check release' }),
        message: (_id, change) => change.summary,
      });
      const registry = createOperationRegistry([
        defineOperation({
          name: 'work.send',
          description: 'Synthetic queued input',
          inputSchema: z.unknown(),
          resultSchema: z.unknown(),
          execute: async () => {
            sends++;
            return { ok: true, value: { delivered: false, inputId: 'synthetic-pending-input' } };
          },
        }),
      ]);
      const handler = createSessionScheduleFire({
        scheduler,
        status: async () => 'done',
        deliver: createScheduleDelivery(db, () => registry).deliver,
      });
      const result = await handler(job);
      expect(result).toEqual({ outcome: 'fired' });
      expect(scheduler.repo.get(row.id)).toMatchObject({
        status: 'active',
        factsDigest: 'reminder',
        lastOutcome: 'fired',
        pendingJobId: expect.any(String),
      });
      for (let cadence = 0; cadence < 2; cadence++) {
        const next = scheduler.repo.get(row.id)!;
        expect(await handler(db.getJobQueueRepo().getJob(next.pendingJobId!)!)).toEqual({
          outcome: 'skipped_unchanged',
        });
      }
      expect(sends).toBe(1);
    }
  );
});

describe('a Codex thread whose status is unconfirmed', () => {
  const busy = { ok: false, reason: 'busy', detail: 'Codex thread status is unconfirmed.' };
  const setup = (alwaysFire: boolean) => {
    const scheduler = new SessionScheduler(db.getDatabase(), db.getJobQueueRepo());
    const row = scheduler.create({
      target: { adapter: 'codex-desktop', id: 'thread' },
      sourceKind: 'reminder',
      sourceId: 'venue',
      note: 'Call the venue',
      nudgeEvery: 1,
      cadence: { kind: 'once', at: Date.now() + 60_000 },
      createdBySession: null,
    });
    scheduler.registerSource({
      kind: 'reminder',
      alwaysFire,
      facts: async () => ({ digest: 'venue', summary: 'Call the venue' }),
      message: (_id, change) => change.summary,
    });
    const receipt = { executionId: 'execution', inputId: 'input' };
    const sent: string[] = [];
    const reads: Array<() => unknown> = [];
    const registry = createOperationRegistry([
      defineOperation({
        name: 'work.send',
        description: 'Synthetic send whose acknowledgment is delayed',
        inputSchema: z.object({ message: z.string() }),
        resultSchema: z.unknown(),
        execute: async (input) => {
          sent.push(input.message);
          return { ok: true, value: { delivered: false, unconfirmed: true, receipt } };
        },
      }),
      defineOperation({
        name: 'work.status',
        description: 'Synthetic status reads',
        inputSchema: z.unknown(),
        resultSchema: z.unknown(),
        execute: async () => reads.shift()!(),
      }),
    ]);
    const delivery = createScheduleDelivery(db, () => registry);
    const fire = () =>
      createSessionScheduleFire({ scheduler, ...delivery })(
        db.getJobQueueRepo().getJob(scheduler.repo.get(row.id)!.pendingJobId!)!
      );
    return { scheduler, row, receipt, sent, reads, fire };
  };

  test('a due wake is skipped as busy and the schedule survives', async () => {
    const { scheduler, row, sent, reads, fire } = setup(false);
    reads.push(() => busy);
    expect(await fire()).toEqual({ outcome: 'skipped_busy' });
    expect(sent).toEqual([]);
    expect(scheduler.repo.get(row.id)).toMatchObject({
      status: 'active',
      lastOutcome: 'skipped_busy',
      pendingJobId: expect.any(String),
    });
  });

  test.each([false, true])(
    'a thread that turns busy between the two reads keeps the saved receipt (alwaysFire %p)',
    async (alwaysFire) => {
      const { scheduler, row, receipt, sent, reads, fire } = setup(alwaysFire);
      const done = (state: string) => () => ({
        ok: true,
        value: { status: 'done', inputEvidence: { receipt, state } },
      });
      reads.push(done('pending'));
      expect(await fire()).toEqual({ outcome: 'skipped_delivery_unconfirmed' });
      reads.push(done('pending'), () => busy);
      expect(await fire()).toEqual({ outcome: 'skipped_delivery_unconfirmed' });
      expect(scheduler.repo.get(row.id)?.status).toBe('active');
      reads.push(alwaysFire ? () => busy : done('pending'), done('observed'));
      expect(await fire()).toEqual({ outcome: 'fired' });
      expect(sent).toHaveLength(1);
      expect(scheduler.repo.get(row.id)).toMatchObject({ status: 'done', lastOutcome: 'fired' });
    }
  );
});
