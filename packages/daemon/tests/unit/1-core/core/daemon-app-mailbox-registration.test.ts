import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SDKUserMessage } from '@hyperneo/shared/sdk';
import { createDaemonApp, type DaemonAppContext } from '../../../../src/app';
import type { Config } from '../../../../src/config';
import { MAILBOX_EXPIRE_FIRE } from '../../../../src/lib/job-queue-constants';
import * as delivery from '../../../../src/lib/mailbox/delivery';
import * as modelDelivery from '../../../../src/lib/job-handlers/message-delivery.handler';
import type { Job } from '../../../../src/storage/repositories/job-queue-repository';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import { neoIntakeMessage } from '../../../../src/lib/neo/intake';
import * as replay from '../../../../src/lib/mailbox/deferred-replay-scheduler';
import * as failure from '../../../../src/lib/mailbox/failure';
import { MAILBOX_LANE } from '../../../../src/lib/mailbox/enqueue';
import { SessionManager } from '../../../../src/lib/session-manager';
import { JobQueueProcessor } from '../../../../src/storage/job-queue-processor';
import { createDefaultSessionResolutionDeps } from '../../../../../space/src/runtime/session-resolution-deps';
import { NodeExecutionRepository } from '../../../../../space/src/storage/node-execution-repository';
import { SpaceTaskRepository } from '../../../../../space/src/storage/space-task-repository';
import { SpaceLongHorizonAgentRepository } from '../../../../../space/src/storage/space-long-horizon-agent-repository';
import { createTestSession } from '../../../helpers/database';
import { createMailboxEntry } from '../../../../src/lib/mailbox/entry';
import { enqueueMailboxEntry } from '../../../../src/lib/mailbox/enqueue';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules';
import { createScheduleDelivery } from '../../../../src/lib/scheduler/session-schedule-delivery';
import * as restartRecovery from '../../../../src/lib/agent/restart-turn-recovery';

if (typeof (globalThis as { Bun?: unknown }).Bun === 'undefined') {
  (globalThis as { Bun?: unknown }).Bun = { serve: () => ({ stop() {} }) };
}

describe('Daemon app mailbox registration', () => {
  let app: DaemonAppContext | undefined;
  let settingsDir: string;
  let originalSettingsDir: string | undefined;
  let deliveryDeps: delivery.MailboxDeliveryDeps;
  let failureDeps: failure.MailboxFailureDeps;
  let modelDeliveryDeps: modelDelivery.MessageDeliveryHandlerDeps;
  let deliveryHandler: ReturnType<typeof delivery.createMailboxDeliveryHandler>;
  let deadHandler: ReturnType<typeof failure.createMailboxDeadHandler>;
  let scheduler: ReturnType<typeof replay.createMailboxDeferredReplayScheduler>;
  let suppressReplay: (sessionId: string) => void;
  let registrations: Array<{
    owner: JobQueueProcessor;
    args: Parameters<JobQueueProcessor['register']>;
  }>;
  let lifecycle: string[];
  let recoveryDeps: restartRecovery.RestartRecoveryDeps;

  function sharedLookup() {
    const db = app!.db.getDatabase();
    return createDefaultSessionResolutionDeps({
      sessionManager: app!.sessionManager,
      taskAgentManager: app!.taskAgentManager,
      spaceRuntimeService: app!.spaceRuntimeService,
      nodeExecutionRepo: new NodeExecutionRepository(db),
      taskRepo: new SpaceTaskRepository(db),
      longHorizonAgentRepo: new SpaceLongHorizonAgentRepository(db),
    }).getSession;
  }

  function lookupSession(status = 'active', tools = false, id = 'session') {
    return {
      getSessionData: () => ({
        id,
        status,
        config: tools ? { workerOperations: true } : {},
      }),
    } as unknown as NonNullable<ReturnType<SessionManager['getCachedSession']>>;
  }

  beforeEach(async () => {
    originalSettingsDir = process.env.TEST_USER_SETTINGS_DIR;
    settingsDir = mkdtempSync(join(tmpdir(), 'mailbox-registration-'));
    process.env.TEST_USER_SETTINGS_DIR = settingsDir;
    spyOn(Bun, 'serve').mockImplementation(() => ({ stop() {} }) as never);
    registrations = [];
    lifecycle = [];
    const recover = restartRecovery.recoverRestartCutTurns;
    spyOn(restartRecovery, 'recoverRestartCutTurns').mockImplementation((ids, deps) => {
      recoveryDeps = deps;
      return recover(ids, deps);
    });
    const register = JobQueueProcessor.prototype.register;
    spyOn(JobQueueProcessor.prototype, 'register').mockImplementation(function (...args) {
      registrations.push({ owner: this, args });
      lifecycle.push(args[0]);
      return register.apply(this, args);
    });
    spyOn(JobQueueProcessor.prototype, 'start').mockImplementation(() => {
      lifecycle.push('start');
    });
    const createModelDelivery = modelDelivery.createMessageDeliveryHandler;
    spyOn(modelDelivery, 'createMessageDeliveryHandler').mockImplementation((deps) => {
      modelDeliveryDeps = deps;
      return createModelDelivery(deps);
    });
    const createDelivery = delivery.createMailboxDeliveryHandler;
    spyOn(delivery, 'createMailboxDeliveryHandler').mockImplementation((deps) => {
      deliveryDeps = deps;
      deliveryHandler = createDelivery(deps);
      return deliveryHandler;
    });
    const createFailure = failure.createMailboxDeadHandler;
    spyOn(failure, 'createMailboxDeadHandler').mockImplementation((log, deps) => {
      expect(deps).toBeDefined();
      failureDeps = deps!;
      deadHandler = createFailure(log, deps);
      return deadHandler;
    });
    const createReplay = replay.createMailboxDeferredReplayScheduler;
    spyOn(replay, 'createMailboxDeferredReplayScheduler').mockImplementation((deps) => {
      scheduler = createReplay(deps);
      return scheduler;
    });
    const setSuppressor = SessionManager.prototype.setMailboxDeferredReplaySuppressor;
    spyOn(SessionManager.prototype, 'setMailboxDeferredReplaySuppressor').mockImplementation(
      function (suppressor) {
        suppressReplay = suppressor;
        setSuppressor.call(this, suppressor);
      }
    );
    const config: Config = {
      host: 'localhost',
      port: 0,
      defaultModel: 'claude-sonnet-4-5-20250929',
      maxTokens: 8192,
      temperature: 1,
      dbPath: ':memory:',
      maxSessions: 10,
      maxSubscriptionsPerClient: 128,
      nodeEnv: 'test',
      disableWorktrees: true,
      structuredLogMaxBytes: 10 * 1024 * 1024,
      structuredLogRetainedFiles: 5,
      structuredLogMaxPendingBytes: 2 * 1024 * 1024,
    };
    app = await createDaemonApp({ config, verbose: false, standalone: false });
  }, 30_000);

  afterEach(async () => {
    try {
      await app?.cleanup();
    } finally {
      app = undefined;
      mock.restore();
      if (originalSettingsDir === undefined) delete process.env.TEST_USER_SETTINGS_DIR;
      else process.env.TEST_USER_SETTINGS_DIR = originalSettingsDir;
      rmSync(settingsDir, { recursive: true, force: true });
    }
  });

  test('registers session FIFO delivery and separate expiration before processors start', () => {
    const mailbox = registrations.filter(({ args }) => args[0] === MAILBOX_LANE);
    const expiration = registrations.filter(({ args }) => args[0] === MAILBOX_EXPIRE_FIRE);
    expect(mailbox).toHaveLength(1);
    expect(expiration).toHaveLength(1);
    expect(mailbox[0].owner).toBe(app!.jobProcessor);
    expect(mailbox[0].args[1]).toBe(deliveryHandler);
    expect(expiration[0].owner).not.toBe(app!.jobProcessor);
    expect(mailbox[0].args[2]).toEqual({
      dequeueMode: { kind: 'session-fifo', sessionIdPath: '$.to.sessionId' },
      onDead: deadHandler,
    });
    expect(lifecycle.indexOf(MAILBOX_EXPIRE_FIRE)).toBeLessThan(lifecycle.indexOf(MAILBOX_LANE));
    expect(lifecycle.indexOf(MAILBOX_LANE)).toBeLessThan(lifecycle.indexOf('start'));
    expect(deliveryDeps.jobQueue).toBe(app!.jobQueue);
    expect(deliveryDeps.db).toBe(app!.db.getDatabase());
    expect(deliveryDeps.sdkMessageRepo).toBe(app!.db.getSDKMessageRepo());
    expect(failureDeps.sdkMessageRepo).toBe(deliveryDeps.sdkMessageRepo);
  });

  async function recipient(neo: boolean) {
    const id = neo ? 'neo:root' : 'ordinary';
    await app!.db.createSession(createTestSession(id));
    if (neo)
      app!.db
        .getDatabase()
        .prepare("INSERT INTO neo_session_bindings(session_id,kind) VALUES (?,'neo')")
        .run(id);
    spyOn(app!.sessionManager, 'getSessionAsync').mockResolvedValue(lookupSession());
    return id;
  }

  async function listening(enabled: boolean, clientId = 'listener') {
    if (!app!.messageHub.getRouter()!.getClientById(clientId))
      app!.messageHub
        .getRouter()!
        .registerConnection({ id: clientId, isOpen: () => true, send() {} });
    const result = await invokeOperation(
      app!.sessionManager.getOperationRegistry(),
      'neo.speech.listen',
      { sessionId: 'neo:root', enabled },
      {
        source: 'rpc',
        principal: 'local',
        clientId,
        device: { deviceId: `synthetic-${clientId}`, kind: 'human' },
      }
    );
    expect(result).toMatchObject({ kind: 'completed', value: { ok: true } });
  }

  async function modelInput(content: SDKUserMessage['message']['content'], inputKind = 'human') {
    const pending = { content, inputKind, sendStatus: 'enqueued' };
    const loaded = await modelDeliveryDeps.prepareContent!(pending, {
      payload: { sessionId: 'neo:root' },
    } as Job);
    return typeof loaded.content === 'string'
      ? loaded.content
      : loaded.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  }

  test('listening case 4: typed request then live listening uses delivery-time state', async () => {
    await recipient(true);
    const message = neoIntakeMessage({
      sessionId: 'neo:root',
      requestId: crypto.randomUUID(),
      content: 'Check this',
      inputMode: 'text',
      speech: false,
    });
    await listening(true);
    const delivered = await modelInput(message.message.content);
    expect(delivered).toContain('[input: text]');
    expect(delivered).toContain('[listening: yes]');
    expect(delivered).toContain('Publish a linked reply to this message in this turn with spoken.');
  });

  test('listening case 5: live request then leaving voice uses a text acknowledgment', async () => {
    await recipient(true);
    await listening(true);
    const message = neoIntakeMessage({
      sessionId: 'neo:root',
      requestId: crypto.randomUUID(),
      content: 'Check this',
      inputMode: 'live_voice',
      speech: true,
    });
    await listening(false);
    const delivered = await modelInput(message.message.content);
    expect(delivered).toContain('[input: live_voice]');
    expect(delivered).toContain('[listening: no]');
    expect(delivered).toContain('Publish a linked reply to this message in this turn.');
    expect(delivered).not.toContain('in this turn with spoken');
  });

  test.each(['worker report', 'scheduled wake'])(
    'listening case 6: %s carries current state without a human acknowledgment',
    async (content) => {
      await recipient(true);
      await listening(true);
      const delivered = await modelInput(content, 'system');
      expect(delivered).toContain('[listening: yes]');
      expect(delivered).not.toContain('Publish a linked reply to this message');
      await listening(false);
      expect(await modelInput(content, 'system')).toContain('[listening: no]');
    }
  );

  test('listening changes inject only into a processing turn and preserve last-client wins', async () => {
    await recipient(true);
    let status = 'idle';
    spyOn(app!.sessionManager, 'getCachedSession').mockImplementation(
      () => ({ getProcessingState: () => ({ status }) }) as never
    );
    const injected = () =>
      app!.jobQueue.listActiveByPayload('message_delivery', { sessionId: 'neo:root' });
    const lastText = () =>
      app!.db
        .getSDKMessageRepo()
        .getDeliveryContent('neo:root', injected().at(-1)!.payload.messageUuid as string)?.content;
    await listening(true);
    expect(injected()).toHaveLength(0);
    status = 'processing';
    await listening(false);
    expect(JSON.stringify(lastText())).toContain('The human stopped listening.');
    await listening(true);
    expect(JSON.stringify(lastText())).toContain('The human is now listening.');
    const count = injected().length;
    await listening(true, 'other');
    await listening(false, 'listener');
    expect(injected()).toHaveLength(count);
    expect(await modelInput('worker', 'system')).toContain('[listening: yes]');
    status = 'idle';
    await listening(false, 'other');
    expect(injected()).toHaveLength(count);
  });

  test('an ordinary recipient still receives an untyped worker message immediately', async () => {
    const id = await recipient(false);
    enqueueMailboxEntry(
      app!.jobQueue,
      createMailboxEntry({
        to: { kind: 'session', sessionId: id },
        origin: 'session:worker',
        messageUuid: 'ordinary-report',
        message: {
          type: 'user',
          parent_tool_use_id: null,
          message: { content: 'Ordinary report' },
        },
      })
    );
    await deliveryHandler(app!.jobQueue.dequeue('mailbox')[0]);
    expect(app!.db.getSDKMessageRepo().findMessageIdByUuid(id, 'ordinary-report')).not.toBeNull();
  });

  test('a scheduled Neo reminder reaches delivery immediately', async () => {
    const id = await recipient(true);
    const scheduler = new SessionScheduler(app!.db.getDatabase(), app!.jobQueue);
    const schedule = scheduler.create({
      target: { adapter: 'hyperneo', id },
      sourceKind: 'reminder',
      sourceId: 'neo-check',
      note: 'Check now',
      cadence: { kind: 'every', everyMs: 60000 },
      createdBySession: null,
    });
    await createScheduleDelivery(app!.db, () => app!.sessionManager.getOperationRegistry()).deliver(
      schedule,
      'scheduled-report',
      'Check now'
    );
    await deliveryHandler(app!.jobQueue.dequeue('mailbox')[0]);
    expect(app!.db.getSDKMessageRepo().findMessageIdByUuid(id, 'scheduled-report')).not.toBeNull();
  });

  test('the actual restart-recovery note producer wakes Neo immediately', async () => {
    const id = await recipient(true);
    await recoveryDeps.sendNote(id, 'cut-off-prompt');
    await deliveryHandler(app!.jobQueue.dequeue('mailbox')[0]);
    expect(
      app!.db.getSDKMessageRepo().findMessageIdByUuid(id, 'restart-recovery:cut-off-prompt')
    ).not.toBeNull();
  });

  test('a resent prompt keeps its place ahead of a later one still waiting', async () => {
    const id = await recipient(false);
    const { jobQueue, db } = app!;
    const deliver = (uuid: string, createdAt: number, admissionRowid: number) =>
      jobQueue.enqueue({
        queue: 'message_delivery',
        payload: { sessionId: id, messageUuid: uuid, origin: 'chat', admissionRowid },
        createdAt,
      });
    const next = () => {
      const [job] = jobQueue.dequeueSessionFifo('message_delivery');
      jobQueue.complete(job.id);
      return job.payload.messageUuid;
    };
    await db.saveUserMessage(
      id,
      {
        type: 'user',
        uuid: 'read-by-nobody',
        session_id: id,
        parent_tool_use_id: null,
        message: { role: 'user', content: 'first' },
      } as never,
      'consumed'
    );
    deliver('read-by-nobody', 1_000, 1);
    expect(next()).toBe('read-by-nobody');
    deliver('still-waiting', 1_000, 2);
    expect(await recoveryDeps.resend(id, 'read-by-nobody', true)).toBe(true);
    expect([next(), next()]).toEqual(['read-by-nobody', 'still-waiting']);
  });

  test('publishes delivery, deferred and failure status using the current event bus', async () => {
    const publish = spyOn(app!.internalEventBus, 'publish').mockRejectedValue(new Error('offline'));
    deliveryDeps.publishStatusChanged!('session', 'enqueued-row', 'enqueued');
    await deliveryDeps.publishDeferredStatus!('session', 'deferred-row');
    await deliveryDeps.publishFailed!('session', 'failed-row');
    await failureDeps.publishFailed!('session', 'dead-row');
    expect(publish.mock.calls).toEqual([
      [
        'messages.statusChanged',
        { sessionId: 'session', messageIds: ['enqueued-row'], status: 'enqueued' },
      ],
      [
        'messages.statusChanged',
        { sessionId: 'session', messageIds: ['deferred-row'], status: 'deferred' },
      ],
      [
        'messages.statusChanged',
        { sessionId: 'session', messageIds: ['failed-row'], status: 'failed' },
      ],
      [
        'messages.statusChanged',
        { sessionId: 'session', messageIds: ['dead-row'], status: 'failed' },
      ],
    ]);
  });

  test('connects deferred replay scheduling and session suppression to the same owner', () => {
    const schedule = spyOn(scheduler, 'schedule').mockImplementation(() => {});
    const cancel = spyOn(scheduler, 'cancel').mockImplementation(() => {});
    deliveryDeps.scheduleDeferredReplay!('session');
    suppressReplay('session');
    expect(schedule.mock.calls).toEqual([['session']]);
    expect(cancel.mock.calls).toEqual([['session']]);
  });

  test('failure callbacks persist failed messages and look up the session when settling', async () => {
    const save = spyOn(app!.db, 'saveUserMessage').mockResolvedValue('failed-row');
    const message = {
      type: 'user',
      session_id: 'session',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'undelivered' },
    } as SDKUserMessage;
    expect(await failureDeps.saveFailed('session', message, 'system')).toBe('failed-row');
    expect(save.mock.calls).toEqual([['session', message, 'failed', 'system']]);
    const settle = mock(async () => {});
    const cached = spyOn(app!.sessionManager, 'getCachedSession').mockReturnValue(null);
    await failureDeps.settleSkipped!('session', 'message');
    cached.mockReturnValue({ settleSkippedDelivery: settle } as unknown as NonNullable<
      ReturnType<SessionManager['getCachedSession']>
    >);
    await failureDeps.settleSkipped!('session', 'message');
    expect(cached.mock.calls).toEqual([['session'], ['session']]);
    expect(settle.mock.calls).toEqual([['message']]);
  });

  describe.each(['indexed', 'async'] as const)('%s session lookup', (source) => {
    test.each([
      ['ordinary active', 'session', 'active', false, true, true],
      ['ordinary ended', 'session', 'ended', false, false, false],
      ['ordinary archived', 'session', 'archived', false, true, false],
      ['workflow bare', 'space:s:task:t:exec:e', 'active', false, false, false],
      ['workflow ready', 'space:s:task:t:exec:e', 'active', true, true, true],
      ['workflow archived', 'space:s:task:t:exec:e', 'archived', true, true, false],
    ] as const)(
      '%s preserves mailbox/shared eligibility',
      async (_label, sessionId, status, tools, mailboxAccepts, sharedAccepts) => {
        const session = lookupSession(status, tools, sessionId);
        const indexed = spyOn(app!.taskAgentManager, 'getSubSession').mockReturnValue(
          source === 'indexed' ? session : undefined
        );
        const cached = spyOn(app!.sessionManager, 'getCachedSession').mockReturnValue(session);
        const asyncLookup = spyOn(app!.sessionManager, 'getSessionAsync').mockResolvedValue(
          session
        );
        expect(await deliveryDeps.getSession(sessionId)).toBe(mailboxAccepts ? session : null);
        expect(await sharedLookup()(sessionId)).toBe(sharedAccepts ? session : null);
        expect(indexed.mock.calls).toEqual([[sessionId], [sessionId]]);
        expect(cached.mock.calls).toEqual(source === 'indexed' ? [[sessionId], [sessionId]] : []);
        expect(asyncLookup.mock.calls).toEqual(
          source === 'async' ? [[sessionId], [sessionId]] : []
        );
      }
    );
  });

  test('both lookups fall back when the indexed session is not the cached instance', async () => {
    const stale = lookupSession('ended');
    const current = lookupSession();
    spyOn(app!.taskAgentManager, 'getSubSession').mockReturnValue(stale);
    spyOn(app!.sessionManager, 'getCachedSession').mockReturnValue(current);
    const asyncLookup = spyOn(app!.sessionManager, 'getSessionAsync').mockResolvedValue(current);
    expect(await deliveryDeps.getSession('session')).toBe(current);
    expect(await sharedLookup()('session')).toBe(current);
    expect(asyncLookup.mock.calls).toEqual([['session'], ['session']]);
  });

  test('both lookups preserve missing results and propagate async lookup errors', async () => {
    spyOn(app!.taskAgentManager, 'getSubSession').mockReturnValue(undefined);
    const cached = spyOn(app!.sessionManager, 'getCachedSession');
    const asyncLookup = spyOn(app!.sessionManager, 'getSessionAsync').mockResolvedValue(null);
    const resolve = sharedLookup();
    expect(await deliveryDeps.getSession('session')).toBeNull();
    expect(await resolve('session')).toBeNull();
    const error = new Error('lookup failed');
    asyncLookup.mockRejectedValue(error);
    await expect(deliveryDeps.getSession('session')).rejects.toBe(error);
    await expect(resolve('session')).rejects.toBe(error);
    expect(cached).not.toHaveBeenCalled();
    expect(asyncLookup.mock.calls).toEqual(Array.from({ length: 4 }, () => ['session']));
  });

  test('mailbox archive checks read current storage separately from session lookup', () => {
    const read = spyOn(app!.reactiveDb.db, 'getSession').mockReturnValue(null);
    expect(deliveryDeps.isSessionArchived('session')).toBe(false);
    read.mockReturnValue({ status: 'archived' } as NonNullable<
      ReturnType<DaemonAppContext['db']['getSession']>
    >);
    expect(deliveryDeps.isSessionArchived('session')).toBe(true);
    read.mockReturnValue({ status: 'active' } as NonNullable<
      ReturnType<DaemonAppContext['db']['getSession']>
    >);
    expect(deliveryDeps.isSessionArchived('session')).toBe(false);
    expect(read.mock.calls).toEqual([['session'], ['session'], ['session']]);
  });
});
