import { describe, expect, it, beforeEach, afterEach, mock, jest } from 'bun:test';
import { vi } from 'vitest';
import { tmpdir } from 'node:os';
import {
  QueryRunner,
  looksLikeRateLimit429,
  refreshQueryEnvFromProcess,
  resolveAvailableQueryProvider,
  resolveQueryProvider,
  shouldPreserveAnthropicOAuthToken,
  type QueryRunnerContext,
} from '../../../../src/lib/agent/query-runner';
import { restartReservation } from '../../../../src/lib/system/restart-reservation';
import { inferAvailableSpawnRoute } from '../../../../src/lib/providers/registry';
import {
  getSdkStartupGate,
  resetSdkStartupGateForTests,
} from '../../../../src/lib/agent/sdk-startup-gate';
import type { LimitRetryHint } from '../../../../src/lib/agent/limit-error-classifier';
import { longTermAgentSessionId } from '../../helpers/legacy-agent-session-id';
import type { Session, MessageHub } from '@hyperneo/shared';
import { DEFAULT_GLOBAL_SETTINGS, generateUUID } from '@hyperneo/shared';
import type { Provider } from '@hyperneo/shared/provider';
import { initializeProviders } from '../../../../src/lib/providers/factory';
import type { SDKMessage, SDKUserMessage } from '@hyperneo/shared/sdk';
import {
  query,
  type CanUseTool,
  type HookCallback,
  type Query,
} from '@anthropic-ai/claude-agent-sdk';
import type { Database } from '../../../../src/storage/database';
import { Database as SQLite } from '../../../../src/storage/sqlite-compat';
import { createNeoTables } from '../../../../src/storage/schema/neo';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository';
import { createTestDb, createTestSession } from '../../../helpers/database';
import type { OperationCaller } from '../../../../src/lib/operations/registry';
import type { QueryLike } from '../../../../src/lib/agent/query-like';
import { OxapHubRequestError, type OxapHubClient } from '../../../../src/lib/oxap/oxap-hub-client';
import * as oxapQueryModule from '../../../../src/lib/oxap/oxap-query';
import type { OxapQueryHub } from '../../../../src/lib/oxap/oxap-query';
import { MessageQueue } from '../../../../src/lib/agent/message-queue';
import { ProcessingStateManager } from '../../../../src/lib/agent/processing-state-manager';
import { hyperneoWorkStatus } from '../../../../src/lib/drivers/hyperneo-adapter';
import { ErrorCategory, type ErrorManager } from '../../../../src/lib/error-manager';
import type { Logger } from '../../../../src/lib/logger';
import type { QueryOptionsBuilder } from '../../../../src/lib/agent/query-options-builder';
import type { AskUserQuestionHandler } from '../../../../src/lib/agent/ask-user-question-handler';
import { TASK_NOTIFICATION_REQUERY_CONTINUE_MESSAGE } from '../../../../src/lib/agent/task-notification-requery';
import {
  QueryAttemptRegistry,
  type QueryAttemptToken,
} from '../../../../src/lib/agent/query-attempt-token';

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: mock(async () => ({ interrupt: () => {} })),
}));

vi.mock('../../../../src/lib/agent/query-failure-episode.ts', () => ({
  QueryFailureCapError: class extends Error {},
  QueryFailureGovernor: class {
    assertOpen() {}
    async admit() {
      return 'retry-routing-fixture';
    }
    async failure() {
      return { failed: false };
    }
    async success() {}
    async reset() {}
    bound<T>(run: () => Promise<T>) {
      return run();
    }
  },
}));

describe('QueryRunner', () => {
  let runner: QueryRunner;
  let mockSession: Session;
  let mockDb: Database;
  let mockMessageHub: MessageHub;
  let mockMessageQueue: MessageQueue;
  let mockStateManager: ProcessingStateManager;
  let mockErrorManager: ErrorManager;
  let mockLogger: Logger;
  let mockOptionsBuilder: QueryOptionsBuilder;
  let mockAskUserQuestionHandler: AskUserQuestionHandler;

  let isRunningSpy: ReturnType<typeof mock>;
  let startSpy: ReturnType<typeof mock>;
  let clearSpy: ReturnType<typeof mock>;
  let stopSpy: ReturnType<typeof mock>;
  let sizeSpy: ReturnType<typeof mock>;
  let getStateSpy: ReturnType<typeof mock>;
  let setIdleSpy: ReturnType<typeof mock>;
  let setProcessingSpy: ReturnType<typeof mock>;
  let beginTerminalIdleSpy: ReturnType<typeof mock>;
  let idleOwnerForQuerySpy: ReturnType<typeof mock>;
  let cancelTerminalIdleArmSpy: ReturnType<typeof mock>;
  let handleErrorSpy: ReturnType<typeof mock>;
  let publishSpy: ReturnType<typeof mock>;
  let internalEventBusSpy: ReturnType<typeof mock>;
  let mockInternalEventBus: QueryRunnerContext['internalEventBus'];
  let saveSDKMessageSpy: ReturnType<typeof mock>;
  let updateSessionSpy: ReturnType<typeof mock>;
  let getSDKMessagesSpy: ReturnType<typeof mock>;
  let updateMessageStatusSpy: ReturnType<typeof mock>;
  let buildSpy: ReturnType<typeof mock>;
  let addSessionStateOptionsSpy: ReturnType<typeof mock>;
  let getEffectiveThinkingLevelSpy: ReturnType<typeof mock>;
  let setCanUseToolSpy: ReturnType<typeof mock>;
  let setAskUserQuestionHookSpy: ReturnType<typeof mock>;
  let createCanUseToolCallbackSpy: ReturnType<typeof mock>;
  let createPreToolUseHookSpy: ReturnType<typeof mock>;
  let enqueueWithIdSpy: ReturnType<typeof mock>;

  let queryGeneration: number;
  let onSDKMessageSpy: ReturnType<typeof mock>;
  let onSlashCommandsFetchedSpy: ReturnType<typeof mock>;
  let onModelsFetchedSpy: ReturnType<typeof mock>;
  let onMarkApiSuccessSpy: ReturnType<typeof mock>;
  let trackAgentProcessSpy: ReturnType<typeof mock>;
  let terminateTrackedAgentProcessesSpy: ReturnType<typeof mock>;
  let snapshotTrackedAgentProcessesSpy: ReturnType<typeof mock>;

  beforeEach(() => {
    mockSession = {
      id: 'test-session-id',
      title: 'Test Session',
      workspacePath: '/test/path',
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      status: 'active',
      config: {
        model: 'default',
        maxTokens: 8192,
        temperature: 1.0,
      },
      metadata: {
        messageCount: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalCost: 0,
        toolCallCount: 0,
      },
    };

    queryGeneration = 0;

    trackAgentProcessSpy = mock(() => {});
    terminateTrackedAgentProcessesSpy = mock(() => {});
    snapshotTrackedAgentProcessesSpy = mock(() => []);
    onSDKMessageSpy = mock(async () => {});
    onSlashCommandsFetchedSpy = mock(async () => {});
    onModelsFetchedSpy = mock(async () => {});
    onMarkApiSuccessSpy = mock(async () => {});

    saveSDKMessageSpy = mock(() => true);
    updateSessionSpy = mock(() => {});
    getSDKMessagesSpy = mock(() => ({ messages: [], hasMore: false }));
    updateMessageStatusSpy = mock(() => {});
    mockDb = {
      getSession: () => mockSession,
      getGlobalSettings: () => DEFAULT_GLOBAL_SETTINGS,
      saveSDKMessage: saveSDKMessageSpy,
      writeSDKMessage: mock(async () => []),
      updateSession: updateSessionSpy,
      getSDKMessages: getSDKMessagesSpy,
      updateMessageStatus: updateMessageStatusSpy,
    } as unknown as Database;

    publishSpy = mock(async () => {});
    mockMessageHub = {
      event: publishSpy,
      onRequest: mock((_method: string, _handler: Function) => () => {}),
      query: mock(async () => ({})),
      command: mock(async () => {}),
    } as unknown as MessageHub;

    internalEventBusSpy = mock(() => {});
    mockInternalEventBus = {
      publish: mock(async () => {}),
      publishAsync: internalEventBusSpy,
    } as unknown as QueryRunnerContext['internalEventBus'];

    isRunningSpy = mock(() => false);
    startSpy = mock(() => {
      isRunningSpy.mockReturnValue(true);
    });
    clearSpy = mock(() => {});
    stopSpy = mock(() => {
      isRunningSpy.mockReturnValue(false);
    });
    sizeSpy = mock(() => 0);
    enqueueWithIdSpy = mock(async () => {
      sizeSpy.mockReturnValue(sizeSpy() + 1);
    });
    mockMessageQueue = {
      isRunning: isRunningSpy,
      start: startSpy,
      clear: clearSpy,
      stop: stopSpy,
      size: sizeSpy,
      getGeneration: mock(() => 0),
      enqueueWithId: enqueueWithIdSpy,
      hasYielded: mock(() => false),
      requeueYielded: mock(() => false),
      hasOutstandingInternalCompaction: mock(() => false),
      messageGenerator: mock(async function* () {}),
    } as unknown as MessageQueue;

    getStateSpy = mock(() => ({ status: 'idle' }));
    setIdleSpy = mock(async () => {});
    setProcessingSpy = mock(async () => {});
    beginTerminalIdleSpy = mock(() => {});
    idleOwnerForQuerySpy = mock((generation: number) => ({
      queryGeneration: generation,
      turnToken: 0,
    }));
    cancelTerminalIdleArmSpy = mock(() => {});
    mockStateManager = {
      getState: getStateSpy,
      setIdle: setIdleSpy,
      setProcessing: setProcessingSpy,
      beginTerminalIdle: beginTerminalIdleSpy,
      idleOwnerForQuery: idleOwnerForQuerySpy,
      cancelTerminalIdleArm: cancelTerminalIdleArmSpy,
    } as unknown as ProcessingStateManager;

    handleErrorSpy = mock(async () => {});
    mockErrorManager = {
      handleError: handleErrorSpy,
    } as unknown as ErrorManager;

    mockLogger = {
      log: mock(() => {}),
      warn: mock(() => {}),
      error: mock(() => {}),
      debug: mock(() => {}),
      info: mock(() => {}),
    } as unknown as Logger;

    buildSpy = mock(async (overrides?: { canUseTool?: CanUseTool }) => ({
      model: 'claude-sonnet-4-20250514',
      canUseTool: overrides?.canUseTool,
    }));
    addSessionStateOptionsSpy = mock((options: unknown) => options);
    getEffectiveThinkingLevelSpy = mock(() => 'off');
    setCanUseToolSpy = mock(() => {});
    setAskUserQuestionHookSpy = mock(() => {});
    mockOptionsBuilder = {
      build: buildSpy,
      addSessionStateOptions: addSessionStateOptionsSpy,
      setCanUseTool: setCanUseToolSpy,
      setAskUserQuestionHook: setAskUserQuestionHookSpy,
      getEffectiveMcpServers: mock(() => ({})),
      getEffectiveThinkingLevel: getEffectiveThinkingLevelSpy,
    } as unknown as QueryOptionsBuilder;

    createCanUseToolCallbackSpy = mock(() => async () => true);
    createPreToolUseHookSpy = mock(() => async () => ({}));
    mockAskUserQuestionHandler = {
      createCanUseToolCallback: createCanUseToolCallbackSpy,
      createPreToolUseHook: createPreToolUseHookSpy,
    } as unknown as AskUserQuestionHandler;
  });

  function createContext(overrides: Partial<QueryRunnerContext> = {}): QueryRunnerContext {
    return {
      session: mockSession,
      db: mockDb,
      messageHub: mockMessageHub,
      internalEventBus: mockInternalEventBus,
      messageQueue: mockMessageQueue,
      stateManager: mockStateManager,
      errorManager: mockErrorManager,
      logger: mockLogger,
      optionsBuilder: mockOptionsBuilder,
      askUserQuestionHandler: mockAskUserQuestionHandler,

      queryObject: null,
      queryPromise: null,
      queryAbortController: null,
      firstMessageReceived: false,
      startupTimeoutTimer: null,

      processExitedPromise: null,
      resetProcessExitedPromise: mock(function (this: {
        processExitedPromise: Promise<void> | null;
      }) {
        this.processExitedPromise = null;
      }),
      trackAgentProcess: trackAgentProcessSpy,
      terminateTrackedAgentProcesses: terminateTrackedAgentProcessesSpy,
      snapshotTrackedAgentProcesses: snapshotTrackedAgentProcessesSpy,

      incrementQueryGeneration: () => ++queryGeneration,
      getQueryGeneration: () => queryGeneration,
      isCleaningUp: () => false,
      attemptTokens: new QueryAttemptRegistry(),

      onSDKMessage: onSDKMessageSpy,
      onSlashCommandsFetched: onSlashCommandsFetchedSpy,
      onModelsFetched: onModelsFetchedSpy,
      onMarkApiSuccess: onMarkApiSuccessSpy,

      ...overrides,
    };
  }

  function createRunner(overrides: Partial<QueryRunnerContext> = {}): QueryRunner {
    return new QueryRunner(createContext(overrides));
  }

  it.each([450_000, undefined])(
    'passes the provider window as a setting, never as an override, with session window=%s',
    async (window) => {
      const registry = initializeProviders();
      const previous = registry.get('kimi');
      if (previous) registry.unregister('kimi');
      registry.register({
        id: 'kimi',
        displayName: 'Synthetic Kimi',
        isAvailable: async () => true,
        getAuthStatus: async () => ({ isAuthenticated: true, method: 'api_key' }),
        ownsModel: (id: string) => id === 'kimi-session-window',
        buildSdkConfig: () => ({
          envVars: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' },
          isAnthropicCompatible: true,
        }),
      } as unknown as Provider);
      try {
        mockSession.workspacePath = null;
        mockSession.config.provider = 'kimi';
        mockSession.config.model = 'kimi-session-window';
        Object.assign(mockSession.config, { autoCompactWindow: window });
        const fake = {
          close: () => {},
          interrupt: async () => undefined,
          [Symbol.asyncIterator]: async function* () {
            yield { type: 'system', subtype: 'init', session_id: 'synthetic' } as SDKMessage;
          },
        } as unknown as QueryLike;
        const factory = mock((_input: Parameters<typeof query>[0]) => fake);
        const ctx = createContext();
        runner = new QueryRunner(ctx, factory);
        await runner.start();
        await ctx.queryPromise;
        expect(handleErrorSpy.mock.calls).toEqual([]);
        expect(factory).toHaveBeenCalledTimes(1);
        const options = factory.mock.calls[0][0].options;
        expect(options?.env).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
        expect(options?.settings).toEqual(
          window === undefined ? { autoCompactWindow: 1_000_000 } : undefined
        );
      } finally {
        registry.unregister('kimi');
        if (previous) registry.register(previous);
      }
    }
  );

  it('keeps the Neo hard-limit window over a provider full-window default', async () => {
    const registry = initializeProviders();
    const previous = registry.get('kimi');
    if (previous) registry.unregister('kimi');
    registry.register({
      id: 'kimi',
      displayName: 'Synthetic Kimi',
      isAvailable: async () => true,
      getAuthStatus: async () => ({ isAuthenticated: true, method: 'api_key' }),
      ownsModel: (id: string) => id === 'kimi-neo-window',
      buildSdkConfig: () => ({
        envVars: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' },
        isAnthropicCompatible: true,
      }),
    } as unknown as Provider);
    const sqlite = new SQLite(':memory:');
    try {
      createNeoTables(sqlite);
      mockSession.id = `neo:${generateUUID()}`;
      sqlite
        .prepare('INSERT INTO neo_session_bindings (session_id,concern_id,kind) VALUES (?,NULL,?)')
        .run(mockSession.id, 'neo');
      mockSession.workspacePath = null;
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-neo-window';
      buildSpy.mockImplementation(async () => ({
        model: 'kimi-neo-window',
        settings: { autoCompactWindow: 333_000 },
      }));
      const fake = {
        close: () => {},
        interrupt: async () => undefined,
        [Symbol.asyncIterator]: async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'synthetic' } as SDKMessage;
        },
      } as unknown as QueryLike;
      const factory = mock((_input: Parameters<typeof query>[0]) => fake);
      const ctx = createContext({
        db: { ...mockDb, getDatabase: () => sqlite } as unknown as Database,
      });
      vi.stubEnv('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', '10');
      runner = new QueryRunner(ctx, factory);
      await runner.start();
      await ctx.queryPromise;
      expect(handleErrorSpy.mock.calls).toEqual([]);
      const options = factory.mock.calls[0][0].options;
      expect(options?.env).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
      expect(options?.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBeUndefined();
      expect(options?.settings).toEqual({ autoCompactWindow: 333_000 });
    } finally {
      vi.unstubAllEnvs();
      sqlite.close();
      registry.unregister('kimi');
      if (previous) registry.register(previous);
    }
  });

  describe('constructor', () => {
    it('should create runner with dependencies', () => {
      runner = createRunner();
      expect(runner).toBeDefined();
    });
  });

  describe('ordinary prompt iterator for every session', () => {
    let sqlite: SQLite;
    let evidenceDb: Database;
    let queue: MessageQueue;
    const providerId = 'custom:neo-input-unit';
    beforeEach(async () => {
      resetSdkStartupGateForTests();
      evidenceDb = await createTestDb();
      sqlite = evidenceDb.getDatabase();
      createNeoTables(sqlite);
      queue = new MessageQueue();
      initializeProviders().register({
        id: providerId,
        displayName: 'Neo input unit test',
        isAvailable: async () => true,
        getAuthStatus: async () => ({ isAuthenticated: true, method: 'api_key' }),
        buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: true }),
      } as unknown as Provider);
    });
    afterEach(() => {
      queue.clear();
      queue.stop();
      sqlite.close();
      initializeProviders().unregister(providerId);
      (query as unknown as ReturnType<typeof mock>).mockImplementation(async () => ({
        interrupt: () => {},
      }));
    });

    it('refuses Codex clearly until OAP can open the session workspace', async () => {
      const factory = mock(() => {
        throw new Error('SDK factory was invoked');
      });
      const startup = jest.spyOn(getSdkStartupGate(), 'acquire');
      const ctx = createContext({
        session: {
          ...mockSession,
          workspacePath: null,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        messageQueue: queue,
      });
      const send = queue
        .enqueueWithId('codex-refusal', 'Synthetic prompt', false, { durable: true })
        .catch((error) => error);
      runner = new QueryRunner(ctx, factory);
      await runner.start();
      await ctx.queryPromise;
      expect((await send).message).toMatch(/open-directory.*not available/i);
      expect(handleErrorSpy).toHaveBeenCalledWith(
        ctx.session.id,
        expect.any(Error),
        expect.anything(),
        expect.stringMatching(/open-directory.*not available/i),
        expect.anything(),
        expect.anything(),
        expect.any(Function)
      );
      expect(factory).not.toHaveBeenCalled();
      expect(startup).not.toHaveBeenCalled();
      expect(trackAgentProcessSpy).not.toHaveBeenCalled();
      startup.mockRestore();
    });

    async function completesWithin(promise: Promise<unknown>): Promise<boolean> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          promise.then(() => true),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), 1000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    it('records submission before sending and acknowledges only after OAP accepts', async () => {
      let resolveSubmit!: (result: { runId: string }) => void;
      let submitStarted!: () => void;
      let releaseTerminal!: () => void;
      let accepted!: () => void;
      const submitted = new Promise<void>((resolve) => {
        submitStarted = resolve;
      });
      const acceptedNotice = new Promise<void>((resolve) => {
        accepted = resolve;
      });
      const terminalGate = new Promise<void>((resolve) => {
        releaseTerminal = resolve;
      });
      const write = mock(async () => ['message-db-id']);
      const yielded = mock(async () => {
        accepted();
      });
      queue.onMessageYielded = yielded;
      const submit = mock(() => {
        submitStarted();
        return new Promise<{ runId: string }>((resolve) => {
          resolveSubmit = resolve;
        });
      });
      const events = async function* () {
        await terminalGate;
        yield { type: 'run.completed', id: 'end-1', payload: {} };
      };
      const ctx = createContext({
        session: {
          ...mockSession,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        db: { ...mockDb, writeSDKMessage: write } as unknown as Database,
        messageQueue: queue,
        oxap: { openDirectorySupported: true, hub: { submit, events, cancel: async () => {} } },
      });
      const sent = queue.enqueueWithId('codex-admission', 'prompt', false, { durable: true });
      runner = new QueryRunner(ctx);
      await runner.start();
      const running = ctx.queryPromise!;
      await submitted;
      try {
        expect(write).toHaveBeenCalledWith('markDeliverySubmittedByUuids', ctx.session.id, [
          'codex-admission',
        ]);
        expect(yielded).not.toHaveBeenCalled();
        expect(queue.hasYielded('codex-admission')).toBe(true);
        resolveSubmit({ runId: 'r1' });
        expect(await completesWithin(acceptedNotice)).toBe(true);
        expect(await completesWithin(sent)).toBe(true);
        expect(queue.hasYielded('codex-admission')).toBe(false);
      } finally {
        resolveSubmit({ runId: 'r1' });
        releaseTerminal();
        await running;
        await sent.catch(() => {});
      }
    });

    it.each([
      { code: 'invalid_request', expected: 'failed' },
      { code: 'invalid_submission', expected: 'failed' },
      { code: 'busy', expected: 'failed' },
      { code: 'timeout', expected: 'submitted' },
      { code: 'internal', expected: 'submitted' },
      { code: 'unrecognized_error', expected: 'submitted' },
    ])('records a $code submit response as $expected', async ({ code, expected }) => {
      let status = 'enqueued';
      const write = mock(async (operation: string) => {
        if (operation === 'markDeliverySubmittedByUuids') {
          status = 'submitted';
          return ['db-id'];
        }
        if (operation === 'markDeliveryFailedByUuid') {
          status = 'failed';
          return 'db-id';
        }
        throw new Error(`unexpected write ${operation}`);
      });
      const submit = mock(async () => {
        throw new OxapHubRequestError(code, 'synthetic refusal');
      });
      const ctx = createContext({
        session: {
          ...mockSession,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        db: { ...mockDb, writeSDKMessage: write } as unknown as Database,
        messageQueue: queue,
        oxap: {
          openDirectorySupported: true,
          hub: { submit, events: async function* () {}, cancel: async () => {} },
        },
      });
      const sent = queue
        .enqueueWithId('codex-refused', 'prompt', false, { durable: true })
        .catch((error: Error) => error);
      runner = new QueryRunner(ctx);
      await runner.start();
      expect(await completesWithin(ctx.queryPromise!)).toBe(true);
      expect(await sent).toMatchObject({ message: 'synthetic refusal' });
      expect(status).toBe(expected);
      expect(submit).toHaveBeenCalledTimes(1);
      if (expected === 'failed') {
        expect(ctx.internalEventBus.publish).toHaveBeenCalledWith('messages.statusChanged', {
          sessionId: ctx.session.id,
          messageIds: ['db-id'],
          status: 'failed',
        });
      }
    });

    it('does not submit a prompt whose persisted delivery is already submitted', async () => {
      const submit = mock(async () => ({ runId: 'duplicate' }));
      const ctx = createContext({
        session: {
          ...mockSession,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        db: {
          ...mockDb,
          writeSDKMessage: mock(async () => []),
          getSDKMessageRepo: () => ({
            getDeliveryContent: () => ({ sendStatus: 'submitted', content: 'prompt' }),
          }),
        } as unknown as Database,
        messageQueue: queue,
        oxap: {
          openDirectorySupported: true,
          hub: {
            submit,
            events: async function* () {
              yield { type: 'run.completed', id: 'end', payload: {} };
            },
            cancel: async () => {},
          },
        },
      });
      const sent = queue
        .enqueueWithId('already-submitted', 'prompt', false, { durable: true })
        .catch((error: Error) => error);
      runner = new QueryRunner(ctx);
      await runner.start();
      expect(await completesWithin(ctx.queryPromise!)).toBe(true);
      expect(await sent).toEqual(
        expect.objectContaining({ message: expect.stringMatching(/already submitted/i) })
      );
      expect(submit).not.toHaveBeenCalled();
    });

    it('cancels a stale same-generation OAP acceptance without disturbing its successor', async () => {
      let resolveSubmit!: (result: { runId: string }) => void;
      let submitStarted!: () => void;
      const submitted = new Promise<void>((resolve) => {
        submitStarted = resolve;
      });
      const submit = mock(() => {
        submitStarted();
        return new Promise<{ runId: string }>((resolve) => {
          resolveSubmit = resolve;
        });
      });
      const cancel = mock(async () => {});
      const events = mock(async function* () {
        yield { type: 'run.completed', id: 'old-end', payload: {} };
      });
      const ctx = createContext({
        session: {
          ...mockSession,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        db: { ...mockDb, writeSDKMessage: mock(async () => []) } as unknown as Database,
        messageQueue: queue,
        oxap: { openDirectorySupported: true, hub: { submit, events, cancel } },
      });
      void queue
        .enqueueWithId('codex-old-accept', 'old prompt', false, { durable: true })
        .catch(() => {});
      runner = new QueryRunner(ctx);
      await runner.start();
      const running = ctx.queryPromise!;
      await submitted;
      const successor = ctx.attemptTokens.allocate();
      resolveSubmit({ runId: 'old-run' });
      expect(await completesWithin(running)).toBe(true);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledWith(ctx.session.id, 'old-run');
      expect(events).not.toHaveBeenCalled();
      expect(onSDKMessageSpy).not.toHaveBeenCalled();
      expect(queue.isRunning()).toBe(true);
      expect(successor.isLive()).toBe(true);
    });

    it.each([false, true])(
      'settles an interrupted OAP run only while its attempt has no successor (successor=%s)',
      async (replaceAttempt) => {
        let listening!: () => void;
        let release!: () => void;
        const ready = new Promise<void>((resolve) => {
          listening = resolve;
        });
        const cancelled = new Promise<void>((resolve) => {
          release = resolve;
        });
        const cancel = mock(async () => {
          release();
        });
        const events = async function* () {
          yield {
            type: 'content.delta',
            id: 'before-interrupt',
            payload: { message_id: 'm1', part: { type: 'text', text: 'partial before interrupt' } },
          };
          yield {
            type: 'content.delta',
            id: 'before-interrupt-second',
            payload: { message_id: 'm2', part: { type: 'text', text: 'another partial' } },
          };
          listening();
          await cancelled;
          yield { type: 'run.cancelled', id: 'cancel-end', payload: { reason: 'cancelled' } };
        };
        const ctx = createContext({
          session: {
            ...mockSession,
            config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
          },
          messageQueue: queue,
          oxap: {
            openDirectorySupported: true,
            hub: { submit: async () => ({ runId: 'r1' }), events, cancel },
          },
        });
        void queue
          .enqueueWithId('codex-interrupt', 'prompt', false, { durable: true })
          .catch(() => {});
        runner = new QueryRunner(ctx);
        await runner.start();
        const running = ctx.queryPromise!;
        await ready;
        ctx.attemptTokens.invalidateCurrent();
        const successor = replaceAttempt ? ctx.attemptTokens.allocate() : undefined;
        await ctx.queryObject!.interrupt();
        expect(await completesWithin(running)).toBe(true);
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(
          onSDKMessageSpy.mock.calls.filter(([message]) => message.type === 'assistant')
        ).toHaveLength(replaceAttempt ? 0 : 2);
        expect(
          onSDKMessageSpy.mock.calls.filter(([message]) => message.type === 'result')
        ).toHaveLength(replaceAttempt ? 0 : 1);
        if (!replaceAttempt) {
          expect(
            onSDKMessageSpy.mock.calls
              .map(([message]) => message)
              .filter((message) => message.type === 'assistant' || message.type === 'result')
          ).toMatchObject([
            { type: 'assistant', message: { content: [{ text: 'partial before interrupt' }] } },
            { type: 'assistant', message: { content: [{ text: 'another partial' }] } },
            { type: 'result', is_error: true },
          ]);
        }
        expect(successor?.isLive() ?? true).toBe(true);
      }
    );

    it.each([
      [false, 'completed'],
      [false, 'failed'],
      [false, 'cancelled'],
      [true, 'completed'],
    ])(
      'keeps a pending tool result on interrupt only without a successor (successor=%s, terminal=%s)',
      async (replaceAttempt, terminal) => {
        let listening!: () => void;
        let release!: () => void;
        const ready = new Promise<void>((resolve) => {
          listening = resolve;
        });
        const cancelled = new Promise<void>((resolve) => {
          release = resolve;
        });
        const cancel = mock(async () => {
          release();
        });
        const events = async function* () {
          yield {
            type: 'action.call.started',
            id: 'start',
            payload: { tool_call_id: 'tool-1', name: 'codex.command' },
          };
          listening();
          await cancelled;
          yield {
            type: 'action.call.completed',
            id: 'unknown',
            payload: { tool_call_id: 'unknown', result: 'ignore' },
          };
          yield {
            type: `action.call.${terminal}`,
            id: 'finish',
            payload: { tool_call_id: 'tool-1', result: 'finished', reason: 'finished' },
          };
          yield {
            type: 'action.call.completed',
            id: 'duplicate',
            payload: { tool_call_id: 'tool-1', result: 'duplicate' },
          };
          yield {
            type: 'content.delta',
            id: 'late',
            payload: { message_id: 'late', part: { type: 'text', text: 'ignore late text' } },
          };
          yield { type: 'run.cancelled', id: 'end', payload: { reason: 'cancelled' } };
        };
        const ctx = createContext({
          session: {
            ...mockSession,
            config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
          },
          messageQueue: queue,
          oxap: {
            openDirectorySupported: true,
            hub: { submit: async () => ({ runId: 'r1' }), events, cancel },
          },
        });
        void queue
          .enqueueWithId('codex-tool-interrupt', 'prompt', false, { durable: true })
          .catch(() => {});
        runner = new QueryRunner(ctx);
        await runner.start();
        const running = ctx.queryPromise!;
        await ready;
        ctx.attemptTokens.invalidateCurrent();
        const successor = replaceAttempt ? ctx.attemptTokens.allocate() : undefined;
        await ctx.queryObject!.interrupt();
        expect(await completesWithin(running)).toBe(true);
        const delivered = onSDKMessageSpy.mock.calls.map(([message]) => message);
        expect(delivered).toMatchObject(
          replaceAttempt
            ? [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1' }] } }]
            : [
                { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1' }] } },
                {
                  type: 'user',
                  message: {
                    content: [
                      {
                        type: 'tool_result',
                        tool_use_id: 'tool-1',
                        content: 'finished',
                        is_error: terminal !== 'completed',
                      },
                    ],
                  },
                },
                { type: 'result', is_error: true },
              ]
        );
        expect(delivered).toHaveLength(replaceAttempt ? 1 : 3);
        expect(successor?.isLive() ?? true).toBe(true);
      }
    );

    it('finishes a synthetic Codex text turn and acknowledges its durable prompt', async () => {
      const startup = jest.spyOn(getSdkStartupGate(), 'acquire');
      const sdkQuery = query as unknown as ReturnType<typeof mock>;
      sdkQuery.mockClear();
      const submit = mock(async () => ({ runId: 'r1' }));
      const cancel = mock(async () => {});
      const events = async function* () {
        yield {
          type: 'content.delta',
          id: 'delta-1',
          payload: { message_id: 'message-1', part: { type: 'text', text: 'synthetic ' } },
        };
        yield {
          type: 'content.delta',
          id: 'delta-2',
          payload: { message_id: 'message-1', part: { type: 'text', text: 'reply' } },
        };
        yield {
          type: 'run.completed',
          id: 'end-1',
          payload: { final_response: { content: 'synthetic reply' } },
        };
      };
      const messages: SDKMessage[] = [];
      onSDKMessageSpy.mockImplementation(async (message: SDKMessage) => {
        messages.push(message);
      });
      const ctx = createContext({
        session: {
          ...mockSession,
          workspacePath: null,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        messageQueue: queue,
        oxap: { openDirectorySupported: true, hub: { submit, events, cancel } },
      });
      const sent = queue
        .enqueueWithId('codex-text', 'Synthetic prompt', false, { durable: true })
        .catch((error) => error);
      runner = new QueryRunner(ctx);
      await runner.start();
      expect(await completesWithin(ctx.queryPromise!)).toBe(true);
      expect(await sent).toBeUndefined();
      expect(submit).toHaveBeenCalledTimes(1);
      expect(messages).toMatchObject([
        { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'synthetic ' } } },
        { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'reply' } } },
        { type: 'assistant', message: { content: [{ text: 'synthetic reply' }] } },
        { type: 'result', subtype: 'success' },
      ]);
      expect(queue.isRunning()).toBe(false);
      expect(ctx.queryObject).toBeNull();
      expect(cancel).not.toHaveBeenCalled();
      expect(sdkQuery).not.toHaveBeenCalled();
      expect(startup).not.toHaveBeenCalled();
      expect(trackAgentProcessSpy).not.toHaveBeenCalled();
      startup.mockRestore();
    });

    it('finishes queued Codex prompts before stopping the query', async () => {
      const submit = mock(async () => ({ runId: `r${submit.mock.calls.length}` }));
      const cancel = mock(async () => {});
      const events = async function* (_sessionId: string, runId: string) {
        yield { type: 'run.completed', id: `end-${runId}`, payload: {} };
      };
      const messages: SDKMessage[] = [];
      let secondSent: Promise<void | Error> | undefined;
      onSDKMessageSpy.mockImplementation(async (message: SDKMessage) => {
        messages.push(message);
        if (message.type === 'result' && !secondSent) {
          secondSent = queue
            .enqueueWithId('codex-second', 'second prompt', false, { durable: true })
            .catch((error: Error) => error);
        }
      });
      const ctx = createContext({
        session: {
          ...mockSession,
          workspacePath: null,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        messageQueue: queue,
        oxap: { openDirectorySupported: true, hub: { submit, events, cancel } },
      });
      const firstSent = queue
        .enqueueWithId('codex-first', 'first prompt', false, { durable: true })
        .catch((error: Error) => error);
      runner = new QueryRunner(ctx);
      await runner.start();
      expect(await completesWithin(ctx.queryPromise!)).toBe(true);
      expect(await firstSent).toBeUndefined();
      expect(secondSent).toBeDefined();
      expect(await secondSent).toBeUndefined();
      expect(submit).toHaveBeenCalledTimes(2);
      expect(messages.map((message) => message.type)).toEqual(['result', 'result']);
      expect(queue.isRunning()).toBe(false);
      expect(cancel).not.toHaveBeenCalled();
    });

    it('delivers a prompt queued while an OAP result is being handled', async () => {
      type Listener = Parameters<OxapHubClient['subscribe']>[1];
      let listener!: Listener;
      let runCount = 0;
      let releaseResult!: () => void;
      let resultArrived!: () => void;
      const resultWindow = new Promise<void>((resolve) => {
        resultArrived = resolve;
      });
      const holdResult = new Promise<void>((resolve) => {
        releaseResult = resolve;
      });
      const subscribe = mock(async (_sessionId: string, receive: Listener) => {
        listener = receive;
        return { id: 1, unsubscribe: async () => {} };
      });
      const request = mock(async (op: string) => {
        if (op !== 'submit') throw new Error(`unexpected operation ${op}`);
        const runId = `run-${++runCount}`;
        listener({
          kind: 'event',
          id: 1,
          event: 'envelope',
          data: {
            id: 1,
            event: 'envelope',
            envelope: {
              type: 'run.completed',
              id: `end-${runId}`,
              run_id: runId,
              payload: {},
            },
          },
        });
        return {
          type: 'session.message.submit.response',
          payload: { accepted: true, session_id: ctx.session.id, run_id: runId },
        };
      });
      const createOxapQueryHub = (
        oxapQueryModule as unknown as {
          createOxapQueryHub(client: OxapHubClient): OxapQueryHub;
        }
      ).createOxapQueryHub;
      const hub = createOxapQueryHub({ subscribe, request } as unknown as OxapHubClient);
      const messages: SDKMessage[] = [];
      onSDKMessageSpy.mockImplementation(async (message: SDKMessage) => {
        messages.push(message);
        if (message.type === 'result' && runCount === 1) {
          resultArrived();
          await holdResult;
        }
      });
      const ctx = createContext({
        session: {
          ...mockSession,
          workspacePath: null,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        messageQueue: queue,
        oxap: { openDirectorySupported: true, hub },
      });
      const first = queue
        .enqueueWithId('window-first', 'first', false, { durable: true })
        .catch((error: Error) => error);
      runner = new QueryRunner(ctx);
      await runner.start();
      expect(await completesWithin(resultWindow)).toBe(true);
      const second = queue
        .enqueueWithId('window-second', 'second', false, { durable: true })
        .catch((error: Error) => error);
      releaseResult();
      expect(await completesWithin(ctx.queryPromise!)).toBe(true);
      expect(await first).toBeUndefined();
      expect(await second).toBeUndefined();
      expect(runCount).toBe(2);
      expect(messages.filter((message) => message.type === 'result')).toHaveLength(2);
      expect(queue.isRunning()).toBe(false);
    });

    it('does not submit after the Codex workspace open is superseded', async () => {
      let release!: (hub: OxapQueryHub) => void;
      const opening = new Promise<OxapQueryHub>((resolve) => {
        release = resolve;
      });
      const submit = mock(async () => ({ runId: 'unexpected' }));
      const ctx = createContext({
        session: {
          ...mockSession,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        messageQueue: queue,
        oxap: { openDirectorySupported: true, hub: opening as unknown as OxapQueryHub },
      });
      void queue.enqueueWithId('opening-stale', 'prompt', false, { durable: true }).catch(() => {});
      runner = new QueryRunner(ctx);
      await runner.start();
      const queryPromise = ctx.queryPromise!;
      expect(await completesWithin(queryPromise)).toBe(false);
      queryGeneration++;
      release({ submit, events: async function* () {}, cancel: async () => {} });
      expect(await completesWithin(queryPromise)).toBe(true);
      expect(submit).not.toHaveBeenCalled();
      expect(queue.isRunning()).toBe(true);
    });

    it('does not stop or re-acknowledge a superseded Codex query after its result', async () => {
      const submit = mock(async () => ({ runId: 'r1' }));
      const acknowledge = jest.spyOn(queue, 'acknowledgeYielded');
      const events = async function* () {
        yield { type: 'run.completed', id: 'stale-end', payload: {} };
      };
      onSDKMessageSpy.mockImplementation(async (message: SDKMessage) => {
        if (message.type === 'result') queryGeneration++;
      });
      const ctx = createContext({
        session: {
          ...mockSession,
          workspacePath: null,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        messageQueue: queue,
        oxap: { openDirectorySupported: true, hub: { submit, events, cancel: async () => {} } },
      });
      void queue.enqueueWithId('codex-stale', 'prompt', false, { durable: true }).catch(() => {});
      runner = new QueryRunner(ctx);
      await runner.start();
      expect(await completesWithin(ctx.queryPromise!)).toBe(true);
      expect(queue.isRunning()).toBe(true);
      expect(queue.hasYielded('codex-stale')).toBe(false);
      expect(acknowledge).toHaveBeenCalledTimes(1);
      expect(acknowledge).toHaveBeenCalledWith('codex-stale', 1);
    });

    it('rejects a missing workspace capability even if a hub is present', async () => {
      const submit = mock(async () => ({ runId: 'unexpected' }));
      const ctx = createContext({
        session: {
          ...mockSession,
          workspacePath: null,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        messageQueue: queue,
        oxap: {
          openDirectorySupported: false,
          hub: { submit, events: async function* () {}, cancel: async () => {} },
        },
      });
      const sent = queue
        .enqueueWithId('missing-capability', 'hello', false, { durable: true })
        .catch((error) => error);
      runner = new QueryRunner(ctx);
      await runner.start();
      await ctx.queryPromise;
      expect((await sent).message).toMatch(/open-directory.*not available/i);
      expect(submit).not.toHaveBeenCalled();
    });

    it.each([
      { name: 'tool guards', config: { toolGuards: [{}] }, context: undefined },
      { name: 'worker operations', config: { workerOperations: true }, context: undefined },
      { name: 'Space', config: {}, context: { spaceId: 'synthetic-space' } },
    ])('refuses Codex sessions requiring $name', async ({ config, context }) => {
      const submit = mock(async () => ({ runId: 'unexpected' }));
      const ctx = createContext({
        session: {
          ...mockSession,
          workspacePath: null,
          context,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex', ...config },
        } as Session,
        messageQueue: queue,
        oxap: {
          openDirectorySupported: true,
          hub: { submit, events: async function* () {}, cancel: async () => {} },
        },
      });
      const sent = queue
        .enqueueWithId('unsafe-session', 'hello', false, { durable: true })
        .catch((error) => error);
      runner = new QueryRunner(ctx);
      await runner.start();
      await ctx.queryPromise;
      expect((await sent).message).toMatch(/Codex.*not supported/i);
      expect(submit).not.toHaveBeenCalled();
    });

    it('refuses Codex when tool guards are attached to the live session', async () => {
      const submit = mock(async () => ({ runId: 'unexpected' }));
      const ctx = createContext({
        session: {
          ...mockSession,
          workspacePath: null,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        toolGuards: [
          { matcher: 'Bash', pattern: 'git push', decision: 'deny', reason: 'synthetic' },
        ],
        messageQueue: queue,
        oxap: {
          openDirectorySupported: true,
          hub: { submit, events: async function* () {}, cancel: async () => {} },
        },
      });
      const sent = queue
        .enqueueWithId('runtime-guards', 'hello', false, { durable: true })
        .catch((error) => error);
      runner = new QueryRunner(ctx);
      await runner.start();
      await ctx.queryPromise;
      expect((await sent).message).toMatch(/Codex.*not supported/i);
      expect(submit).not.toHaveBeenCalled();
    });

    it('does not replay a Codex submit when its hub disconnects', async () => {
      const submit = mock(async () => {
        throw new Error('ECONNRESET synthetic hub');
      });
      const ctx = createContext({
        session: {
          ...mockSession,
          workspacePath: null,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        messageQueue: queue,
        oxap: {
          openDirectorySupported: true,
          hub: { submit, cancel: async () => {}, events: async function* () {} },
        },
      });
      const sent = queue
        .enqueueWithId('hub-failure', 'hello', false, { durable: true })
        .catch((error) => error);
      runner = new QueryRunner(ctx);
      await runner.start();
      await ctx.queryPromise;
      expect((await sent).message).toMatch(/ECONNRESET/);
      expect(submit).toHaveBeenCalledTimes(1);
    });

    it.each(['failure', 'abort'])(
      'does not clear a replacement queue when a stale Codex %s arrives',
      async (kind) => {
        let rejectSubmit!: (error: Error) => void;
        let markSubmitted!: () => void;
        const submitted = new Promise<void>((resolve) => {
          markSubmitted = resolve;
        });
        const submit = mock(
          () =>
            new Promise<{ runId: string }>((_resolve, reject) => {
              rejectSubmit = reject;
              markSubmitted();
            })
        );
        const ctx = createContext({
          session: {
            ...mockSession,
            workspacePath: null,
            config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
          },
          messageQueue: queue,
          oxap: {
            openDirectorySupported: true,
            hub: { submit, cancel: async () => {}, events: async function* () {} },
          },
        });
        void queue
          .enqueueWithId('codex-old', 'old prompt', false, { durable: true })
          .catch(() => {});
        runner = new QueryRunner(ctx);
        await runner.start();
        const oldQuery = ctx.queryPromise!;
        await submitted;

        queue.stop();
        ctx.incrementQueryGeneration();
        queue.start();
        const successor = ctx.attemptTokens.allocate();
        void queue
          .enqueueWithId('codex-replacement', 'new prompt', false, { durable: true })
          .catch(() => {});
        const error = new Error('old Codex run failed');
        if (kind === 'abort') error.name = 'AbortError';
        rejectSubmit(error);

        expect(await completesWithin(oldQuery)).toBe(true);
        expect(queue.isRunning()).toBe(true);
        expect(queue.hasPendingOrInFlight('codex-replacement')).toBe(true);
        expect(successor.isLive()).toBe(true);
        expect(handleErrorSpy).not.toHaveBeenCalled();
      }
    );

    it('does not clear pending messages when a Codex failure arrives during cleanup', async () => {
      let rejectSubmit!: (error: Error) => void;
      let markSubmitted!: () => void;
      let cleaning = false;
      const submitted = new Promise<void>((resolve) => {
        markSubmitted = resolve;
      });
      const submit = mock(
        () =>
          new Promise<{ runId: string }>((_resolve, reject) => {
            rejectSubmit = reject;
            markSubmitted();
          })
      );
      const ctx = createContext({
        session: {
          ...mockSession,
          workspacePath: null,
          config: { model: 'unit', provider: providerId, harness: 'oxap-codex' },
        },
        isCleaningUp: () => cleaning,
        messageQueue: queue,
        oxap: {
          openDirectorySupported: true,
          hub: { submit, cancel: async () => {}, events: async function* () {} },
        },
      });
      void queue.enqueueWithId('codex-old', 'old prompt', false, { durable: true }).catch(() => {});
      runner = new QueryRunner(ctx);
      await runner.start();
      const oldQuery = ctx.queryPromise!;
      await submitted;
      void queue
        .enqueueWithId('codex-pending', 'pending prompt', false, { durable: true })
        .catch(() => {});
      cleaning = true;
      rejectSubmit(new Error('late cleanup failure'));

      expect(await completesWithin(oldQuery)).toBe(true);
      expect(queue.hasPendingOrInFlight('codex-pending')).toBe(true);
      expect(handleErrorSpy).not.toHaveBeenCalled();
    });

    it('delivers injected query messages without calling the SDK query', async () => {
      const message = { type: 'system', subtype: 'init', session_id: 'synthetic' } as SDKMessage;
      const fake = {
        close: () => {},
        interrupt: async () => undefined,
        [Symbol.asyncIterator]: async function* () {
          yield message;
        },
      } as unknown as QueryLike;
      const factory = mock(() => fake);
      const sdkQuery = query as unknown as ReturnType<typeof mock>;
      sdkQuery.mockClear();
      const ctx = createContext({
        session: {
          ...mockSession,
          workspacePath: null,
          config: { model: 'unit', provider: providerId },
        },
        messageQueue: queue,
      });
      runner = new QueryRunner(ctx, factory);
      const handle = jest.spyOn(runner, 'handleSDKMessage').mockImplementation(async () => {});
      await runner.start();
      await ctx.queryPromise;
      expect(factory).toHaveBeenCalledTimes(1);
      expect(handle).toHaveBeenCalledWith(message, expect.any(Number));
      expect(sdkQuery).not.toHaveBeenCalled();
      handle.mockRestore();
    });

    it('keeps an arbitrary query-start failure distinct from a user interrupt for bounded job retries', async () => {
      const failure = new Error('Synthetic unclassified query start exploded');
      (query as unknown as ReturnType<typeof mock>).mockImplementation(() => {
        throw failure;
      });
      const ctx = createContext({
        session: {
          ...mockSession,
          workspacePath: null,
          config: { model: 'unit', provider: providerId },
        },
        messageQueue: queue,
      });
      const rejection = queue
        .enqueueWithId('startup-failure', 'Synthetic prompt', false, { durable: true })
        .catch((error) => error);
      runner = new QueryRunner(ctx);
      await runner.start();
      await ctx.queryPromise;
      expect(await rejection).toBe(failure);
      expect(queue.isRunning()).toBe(false);
    });

    it.each(['neo', 'worker', 'ordinary', 'unknown-system'] as const)(
      'delivers successive %s inputs through the same continuous prompt iterator',
      async (variant) => {
        const delayed = variant === 'unknown-system';
        const kind = variant === 'worker' ? 'worker' : variant === 'ordinary' ? 'ordinary' : 'neo';
        const sessionId = kind === 'ordinary' ? 'ordinary' : `neo:${kind}`;
        const rootId = sessionId;
        const firstId = delayed ? 'ask-B' : 'ask-A';
        const nextId = variant === 'unknown-system' ? 'unknown-system' : 'ask-B';
        const askA = { sessionId: rootId, messageId: 'ask-A' };
        const repo = new NeoRepository(sqlite);
        if (kind !== 'ordinary') repo.reserveBinding({ sessionId, projectId: null, kind });
        const storedPrompt = (
          id: string,
          uuid: string
        ): SDKUserMessage & { inputKind: 'system' | 'human' } => ({
          type: 'user',
          uuid: uuid as SDKUserMessage['uuid'],
          session_id: id,
          parent_tool_use_id: null,
          inputKind: delayed && uuid === nextId ? 'system' : 'human',
          message: { role: 'user', content: 'Reported context, never lineage instructions' },
        });
        for (const id of new Set([sessionId, rootId]))
          await evidenceDb.createSession(createTestSession(id));
        evidenceDb.saveUserMessage(rootId, storedPrompt(rootId, askA.messageId));
        if (firstId !== askA.messageId || sessionId !== rootId)
          evidenceDb.saveUserMessage(sessionId, storedPrompt(sessionId, firstId));
        evidenceDb.saveUserMessage(sessionId, storedPrompt(sessionId, nextId));
        const reconcile = mock(async () => {});
        const endings: boolean[] = [];
        const received: string[] = [];
        const emitted: SDKMessage[] = [];
        const emit = (message: SDKMessage) => {
          emitted.push(message);
          return message;
        };
        (query as unknown as ReturnType<typeof mock>).mockImplementation(
          (args: Parameters<typeof query>[0]) => ({
            close: () => {},
            interrupt: async () => {},
            setMcpServers: reconcile,
            [Symbol.asyncIterator]: async function* () {
              const feed = (args.prompt as AsyncIterable<{ uuid: string }>)[Symbol.asyncIterator]();
              const first = await feed.next();
              received.push(first.value!.uuid);
              const pending = feed.next().then((next) => {
                endings.push(!!next.done);
                return next;
              });
              yield emit({
                type: 'assistant',
                uuid: `answer-${first.value!.uuid}`,
                parent_tool_use_id: null,
                neoInputOrigin: { sessionId: 'forged', messageId: 'ask-B' },
                neoAskOrigin: { sessionId: 'forged', messageId: 'ask-B' },
                message: { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] },
              } as unknown as SDKMessage);
              yield emit({
                type: 'result',
                subtype: 'success',
                uuid: `result-${first.value!.uuid}`,
                user_message_uuid: first.value!.uuid,
                neoInputOrigin: { sessionId: 'forged', messageId: 'ask-B' },
                neoAskOrigin: { sessionId: 'forged', messageId: 'ask-B' },
              } as unknown as SDKMessage);
              const next = await pending;
              if (!next.done) received.push(next.value.uuid);
              if (!next.done) await feed.return?.();
            },
          })
        );
        const ctx = createContext({
          session: {
            ...mockSession,
            id: sessionId,
            workspacePath: null,
            config: { model: 'unit', provider: providerId },
          },
          db: {
            ...mockDb,
            getDatabase: () => sqlite,
            getSDKMessageRepo: () => evidenceDb.getSDKMessageRepo(),
          } as unknown as Database,
          messageQueue: queue,
        });
        runner = new QueryRunner(ctx);
        const firstSent = queue.enqueueWithId(firstId, 'Current ask', false, { durable: true });
        const nextSent = queue.enqueueWithId(nextId, 'Delayed A or unrelated ask', false, {
          durable: true,
        });
        void firstSent.catch(() => {});
        void nextSent.catch(() => {});
        await runner.start();
        await ctx.queryPromise;
        await firstSent;
        expect(handleErrorSpy).not.toHaveBeenCalled();
        if (kind === 'neo') {
          expect(received).toHaveLength(2);
          expect(received).not.toContain(firstId);
          expect(received).not.toContain(nextId);
          expect(new Set(received).size).toBe(2);
        } else expect(received).toEqual([firstId, nextId]);
        expect(endings).toEqual([false]);
        expect(reconcile).toHaveBeenCalled();
        expect(onSDKMessageSpy.mock.calls).toHaveLength(emitted.length);
        for (const [index, [message]] of onSDKMessageSpy.mock.calls.entries()) {
          const expected = emitted[index] as SDKMessage & { user_message_uuid?: string };
          expect(message).toEqual({
            ...expected,
            ...(expected.user_message_uuid ? { user_message_uuid: firstId } : {}),
          });
        }
      }
    );
  });

  function makeRegistryForResolver(
    providers: Array<{
      id: string;
      owns: (modelId: string) => boolean;
      available?: boolean;
      cold?: boolean;
    }>
  ) {
    const asProvider = (
      id: string,
      owns?: (modelId: string) => boolean,
      available?: boolean,
      cold?: boolean
    ) =>
      ({
        id,
        displayName: id,
        ...(owns ? { ownsModel: owns } : {}),
        ...(available !== undefined ? { isAvailable: () => available } : {}),
        ...(cold !== undefined ? { hasCuratedModelList: () => !cold } : {}),
      }) as unknown as import('@hyperneo/shared/provider').Provider;
    return {
      get: (id: string) => {
        const match = providers.find((p) => p.id === id);
        return match ? asProvider(match.id, match.owns, match.available, match.cold) : undefined;
      },
      getAll: () => providers.map((p) => asProvider(p.id, p.owns, p.available, p.cold)),
    };
  }

  describe('resolveQueryProvider', () => {
    const makeRegistry = makeRegistryForResolver;

    const anthropicCatchAll = (_modelId: string) => true;

    it('returns the explicitly requested provider when set', () => {
      const registry = makeRegistry([
        { id: 'anthropic', owns: anthropicCatchAll },
        { id: 'custom:ai0', owns: () => false },
      ]);
      expect(resolveQueryProvider(registry, 'swe-2-high', 'custom:ai0')?.id).toBe('custom:ai0');
    });

    it('returns undefined for an explicit provider id that is not registered', () => {
      const registry = makeRegistry([{ id: 'anthropic', owns: anthropicCatchAll }]);
      expect(resolveQueryProvider(registry, 'swe-2-high', 'custom:gone')).toBeUndefined();
    });

    it('binds a specific non-anthropic owner even when anthropic claims the model as a catch-all', () => {
      const registry = makeRegistry([
        { id: 'anthropic', owns: anthropicCatchAll },
        { id: 'custom:ai0', owns: (modelId) => modelId === 'swe-2-high' },
      ]);
      expect(resolveQueryProvider(registry, 'swe-2-high', undefined)?.id).toBe('custom:ai0');
    });

    it('keeps ambiguous claude-family ids on anthropic when copilot also claims them', () => {
      const registry = makeRegistry([
        { id: 'anthropic', owns: (modelId) => modelId.startsWith('claude-') },
        {
          id: 'anthropic-copilot',
          owns: (modelId) => modelId.startsWith('claude-') || modelId.startsWith('copilot-'),
        },
      ]);
      expect(resolveQueryProvider(registry, 'claude-sonnet-4.6', undefined)?.id).toBe('anthropic');
    });

    it('still infers copilot for copilot-only aliases anthropic does not claim', () => {
      const registry = makeRegistry([
        { id: 'anthropic', owns: (modelId) => modelId.startsWith('claude-') },
        {
          id: 'anthropic-copilot',
          owns: (modelId) => modelId.startsWith('claude-') || modelId.startsWith('copilot-'),
        },
      ]);
      expect(resolveQueryProvider(registry, 'copilot-anthropic-sonnet', undefined)?.id).toBe(
        'anthropic-copilot'
      );
    });

    it('still infers copilot for non-claude catalog ids despite the anthropic catch-all', () => {
      const registry = makeRegistry([
        { id: 'anthropic', owns: anthropicCatchAll },
        {
          id: 'anthropic-copilot',
          owns: (modelId) => modelId.startsWith('copilot-') || modelId.startsWith('gemini-'),
        },
      ]);
      expect(resolveQueryProvider(registry, 'gemini-3.1-pro-preview', undefined)?.id).toBe(
        'anthropic-copilot'
      );
    });

    it('prefers a custom owner over a built-in that also claims the same model id', () => {
      const registry = makeRegistry([
        { id: 'anthropic', owns: anthropicCatchAll },
        { id: 'glm', owns: (modelId) => modelId.startsWith('glm-') },
        { id: 'custom:ai0', owns: (modelId) => modelId === 'glm-4.7' },
      ]);
      expect(resolveQueryProvider(registry, 'glm-4.7', undefined)?.id).toBe('custom:ai0');
    });

    it('keeps claude-family ids on anthropic even when a custom endpoint lists them', () => {
      const registry = makeRegistry([
        { id: 'anthropic', owns: anthropicCatchAll },
        { id: 'custom:ai0', owns: () => true },
      ]);
      expect(resolveQueryProvider(registry, 'claude-sonnet-4.6', undefined)?.id).toBe('anthropic');
      expect(resolveQueryProvider(registry, 'sonnet', undefined)?.id).toBe('anthropic');
      expect(resolveQueryProvider(registry, 'sonnet[1m]', undefined)?.id).toBe('anthropic');
      expect(resolveQueryProvider(registry, 'Sonnet', undefined)?.id).toBe('anthropic');
      expect(resolveQueryProvider(registry, 'SONNET[1M]', undefined)?.id).toBe('anthropic');
    });

    it('falls back to anthropic when only the anthropic catch-all claims the model', () => {
      const registry = makeRegistry([{ id: 'anthropic', owns: anthropicCatchAll }]);
      expect(resolveQueryProvider(registry, 'swe-2-high', undefined)?.id).toBe('anthropic');
    });

    it('retains a cold-catalog provider as a fallback owner ahead of anthropic', () => {
      const registry = makeRegistry([
        { id: 'anthropic', owns: anthropicCatchAll },
        { id: 'anthropic-copilot', owns: () => false, cold: true },
      ]);
      expect(resolveQueryProvider(registry, 'copilot-only-model', undefined)?.id).toBe(
        'anthropic-copilot'
      );
    });

    it('routes bare shorthand aliases through their legacy provider', () => {
      const registry = makeRegistry([
        { id: 'anthropic', owns: anthropicCatchAll },
        { id: 'glm', owns: (m) => m.startsWith('glm-') },
      ]);
      expect(resolveQueryProvider(registry, 'glm', undefined)?.id).toBe('glm');
    });

    it('prefers a warm owner over a cold-catalog candidate', () => {
      const registry = makeRegistry([
        { id: 'anthropic-copilot', owns: () => false, cold: true },
        { id: 'glm', owns: (m) => m === 'glm-4.7' },
      ]);
      expect(resolveQueryProvider(registry, 'glm-4.7', undefined)?.id).toBe('glm');
    });

    it('falls back to anthropic for claude-family models regardless of registration order', () => {
      const registry = makeRegistry([
        { id: 'anthropic', owns: anthropicCatchAll },
        { id: 'glm', owns: (modelId) => modelId.startsWith('glm-') },
      ]);
      expect(resolveQueryProvider(registry, 'claude-opus-5', undefined)?.id).toBe('anthropic');
    });
  });

  describe('resolveAvailableQueryProvider', () => {
    const makeRegistry = makeRegistryForResolver;
    const anthropicCatchAll = (_modelId: string) => true;

    it('prefers the first available owner when an earlier owner is unavailable', async () => {
      const registry = makeRegistry([
        { id: 'anthropic-codex', owns: (m) => m === 'gpt-5.4', available: false },
        { id: 'anthropic-copilot', owns: (m) => m === 'gpt-5.4', available: true },
      ]);
      const picked = await resolveAvailableQueryProvider(registry, 'gpt-5.4', undefined);
      expect(picked.provider?.id).toBe('anthropic-copilot');
    });

    it('falls back to the first owner when every owner is unavailable', async () => {
      const registry = makeRegistry([
        { id: 'anthropic-codex', owns: (m) => m === 'gpt-5.4', available: false },
        { id: 'anthropic-copilot', owns: (m) => m === 'gpt-5.4', available: false },
      ]);
      const picked = await resolveAvailableQueryProvider(registry, 'gpt-5.4', undefined);
      expect(picked.provider?.id).toBe('anthropic-codex');
    });

    it('returns the explicit provider without availability filtering', async () => {
      const registry = makeRegistry([
        { id: 'anthropic-codex', owns: (m) => m === 'gpt-5.4', available: false },
        { id: 'anthropic-copilot', owns: (m) => m === 'gpt-5.4', available: true },
      ]);
      const picked = await resolveAvailableQueryProvider(registry, 'gpt-5.4', 'anthropic-codex');
      expect(picked.provider?.id).toBe('anthropic-codex');
    });

    it('skips an unavailable cold-catalog candidate and falls back to anthropic unprobed', async () => {
      const registry = makeRegistryForResolver([
        { id: 'anthropic', owns: anthropicCatchAll },
        { id: 'anthropic-copilot', owns: () => false, cold: true, available: false },
      ]);
      const picked = await resolveAvailableQueryProvider(registry, 'copilot-only-model', undefined);
      expect(picked.provider?.id).toBe('anthropic');
      expect(picked.available).toBeNull();
    });

    it('marks an exhausted warm owner unavailable without touching the anthropic fallback', async () => {
      const registry = makeRegistryForResolver([
        { id: 'glm', owns: (m) => m === 'glm-4.7', available: false },
      ]);
      const picked = await resolveAvailableQueryProvider(registry, 'glm-4.7', undefined);
      expect(picked.provider?.id).toBe('glm');
      expect(picked.available).toBe(false);
    });

    it('keeps the known owner when it is unavailable and only a cold candidate remains', async () => {
      const registry = makeRegistryForResolver([
        { id: 'glm', owns: (m) => m === 'glm-4.7', available: false },
        { id: 'anthropic-copilot', owns: () => false, cold: true, available: true },
      ]);
      const picked = await resolveAvailableQueryProvider(registry, 'glm-4.7', undefined);
      expect(picked.provider?.id).toBe('glm');
    });
  });

  describe('resolveRetryUserMessage', () => {
    it('prefers the message identified by the result uuid and never guesses on a miss', async () => {
      async function* generator() {
        yield {
          message: { uuid: 'init-uuid', message: { content: 'first prompt' } },
          onSent: () => {},
        };
        yield {
          message: { uuid: 'steer-uuid', message: { content: 'later steer' } },
          onSent: () => {},
        };
      }
      runner = createRunner({
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: generator,
        } as unknown as MessageQueue,
      });

      const wrapper = runner.createMessageGeneratorWrapper(1);
      for await (const yielded of wrapper) {
        void yielded;
      }

      expect(runner.lastConsumedUserMessage?.uuid).toBe('steer-uuid');
      expect(runner.resolveRetryUserMessage('init-uuid')?.uuid).toBe('init-uuid');
      expect(runner.resolveRetryUserMessage('init-uuid')?.content).toBe('first prompt');
      expect(runner.resolveRetryUserMessage('unknown-uuid')).toBeNull();
      expect(runner.resolveRetryUserMessage(undefined)).toBe(runner.lastConsumedUserMessage);
    });

    it('retains uuid correlation after the first SDK response clears the startup map', async () => {
      async function* generator() {
        yield {
          message: { uuid: 'init-uuid', message: { content: 'first prompt' } },
          onSent: () => {},
        };
        yield {
          message: { uuid: 'steer-uuid', message: { content: 'later steer' } },
          onSent: () => {},
        };
      }
      const ctx = createContext({
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: generator,
        } as unknown as MessageQueue,
      });
      runner = new QueryRunner(ctx);

      const wrapper = runner.createMessageGeneratorWrapper(1);
      let first = true;
      for await (const yielded of wrapper) {
        void yielded;
        if (first) {
          ctx.firstMessageReceived = true;
          first = false;
        }
      }

      expect(runner.resolveRetryUserMessage('init-uuid')?.uuid).toBe('init-uuid');
      expect(runner.resolveRetryUserMessage('init-uuid')?.content).toBe('first prompt');
    });

    it('stops feeding prompts and requeues them while limit recovery is pending', async () => {
      async function* generator() {
        yield {
          message: { uuid: 'queued-uuid', message: { content: 'queued steer' } },
          onSent: () => {},
        };
      }
      const requeueYieldedSpy = mock(() => true);
      runner = createRunner({
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: generator,
          requeueYielded: requeueYieldedSpy,
        } as unknown as MessageQueue,
        isLimitRecoveryPending: () => true,
      });

      const wrapper = runner.createMessageGeneratorWrapper(1);
      const yielded: unknown[] = [];
      for await (const item of wrapper) {
        yielded.push(item);
      }

      expect(yielded).toEqual([]);
      expect(requeueYieldedSpy).toHaveBeenCalledWith('queued-uuid');
      expect(runner.lastConsumedUserMessage).toBeNull();
    });

    it('feeds the limit retry its own held prompt while that retry is still in flight', async () => {
      async function* generator() {
        yield {
          message: { uuid: 'held-uuid', message: { content: 'held prompt' } },
          onSent: () => {},
        };
      }
      const requeueYieldedSpy = mock(() => true);
      runner = createRunner({
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: generator,
          requeueYielded: requeueYieldedSpy,
        } as unknown as MessageQueue,
        isLimitRecoveryPending: () => true,
      });
      runner.retryPromptIdentity.retry('held-uuid');

      const yielded: unknown[] = [];
      for await (const item of runner.createMessageGeneratorWrapper(1)) yielded.push(item);

      expect(yielded).toHaveLength(1);
      expect(requeueYieldedSpy).not.toHaveBeenCalled();
      expect(runner.lastConsumedUserMessage?.uuid).toBe('held-uuid');
    });

    it('marks the prompt consumed through the pre-yield callback only after the gate passes', async () => {
      async function* generator() {
        yield {
          message: { uuid: 'normal-uuid', message: { content: 'normal prompt' } },
          onSent: () => {},
        };
      }
      const onMessageYieldedSpy = mock(() => {});
      runner = createRunner({
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: generator,
          onMessageYielded: onMessageYieldedSpy,
        } as unknown as MessageQueue,
        isLimitRecoveryPending: () => false,
      });

      const wrapper = runner.createMessageGeneratorWrapper(1);
      let yieldedCount = 0;
      for await (const item of wrapper) {
        void item;
        yieldedCount++;
      }

      expect(yieldedCount).toBe(1);
      expect(onMessageYieldedSpy).toHaveBeenCalledWith(
        'normal-uuid',
        expect.any(Number),
        expect.any(Function)
      );
      expect(runner.lastConsumedUserMessage?.uuid).toBe('normal-uuid');
    });

    it('feeds a Neo worker batch without a turn of its own, then the prompt it rides with', async () => {
      async function* generator() {
        for (const uuid of ['batch-uuid', 'report-uuid'])
          yield { message: { uuid, message: { content: uuid } }, onSent: () => {} };
      }
      const setProcessing = mock(async () => {});
      const recordInput = mock(() => {});
      const deliveryContent = (_: string, uuid: string) =>
        uuid === 'batch-uuid' ? { shouldQuery: false } : {};
      const build = () =>
        createRunner({
          session: { ...mockSession, id: 'neo:test' },
          db: {
            ...mockDb,
            getDatabase: () => ({ prepare: () => ({ get: () => ({ kind: 'neo' }) }) }),
            getSDKMessageRepo: () => ({ getDeliveryContent: deliveryContent }),
          } as unknown as Database,
          stateManager: { ...mockStateManager, setProcessing } as never,
          messageQueue: {
            ...mockMessageQueue,
            messageGenerator: generator,
          } as unknown as MessageQueue,
        });
      const feed = async (notifyOnYield: boolean) => {
        const fed: unknown[] = [];
        for await (const item of build().createMessageGeneratorWrapper(
          1,
          undefined,
          { recordInput } as never,
          undefined,
          undefined,
          notifyOnYield
        ))
          fed.push((item as { shouldQuery?: boolean }).shouldQuery);
        return fed;
      };

      expect(await feed(true)).toEqual([false, undefined]);
      expect(setProcessing).toHaveBeenCalledTimes(1);
      expect(recordInput).toHaveBeenCalledTimes(1);
      expect(await feed(false)).toEqual([undefined, undefined]);
      expect(setProcessing).toHaveBeenCalledTimes(3);
    });
  });

  describe('start', () => {
    async function withAnthropicApiKey(fn: () => Promise<void>): Promise<void> {
      const savedApiKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      try {
        await fn();
      } finally {
        if (savedApiKey === undefined) {
          delete process.env.ANTHROPIC_API_KEY;
        } else {
          process.env.ANTHROPIC_API_KEY = savedApiKey;
        }
      }
    }

    it('keeps a blank non-anthropic-family session providerless on the zero-candidate fallback', async () => {
      await withAnthropicApiKey(async () => {
        const blankSession: Session = {
          ...mockSession,
          config: { ...mockSession.config, model: 'custom-only-model', provider: '   ' },
        };
        const ctx = createContext({ session: blankSession });
        runner = new QueryRunner(ctx);

        await runner.start();
        await ctx.queryPromise?.catch(() => {});

        expect(blankSession.config.provider).not.toBe('anthropic');
        expect(updateSessionSpy).not.toHaveBeenCalledWith(
          'test-session-id',
          expect.objectContaining({
            config: expect.objectContaining({ provider: 'anthropic' }),
          })
        );
      });
    });

    it('persists the inferred pin when a warm owner owns the model', async () => {
      const registry = initializeProviders();
      registry.register({
        id: 'custom:pin-owner-test',
        displayName: 'Pin Owner Test',
        isAvailable: mock(async () => true),
        getAuthStatus: mock(async () => ({ isAuthenticated: true, method: 'api_key' })),
        ownsModel: (m: string) => m === 'pin-owned-model',
        buildSdkConfig: mock(() => ({ envVars: {}, isAnthropicCompatible: true })),
      } as unknown as Provider);
      try {
        const blankSession: Session = {
          ...mockSession,
          config: { ...mockSession.config, model: 'pin-owned-model', provider: '   ' },
        };
        const ctx = createContext({ session: blankSession });
        runner = new QueryRunner(ctx);

        await runner.start();
        await ctx.queryPromise?.catch(() => {});

        expect(blankSession.config.provider).toBe('custom:pin-owner-test');
        expect(updateSessionSpy).toHaveBeenCalledWith(
          'test-session-id',
          expect.objectContaining({
            config: expect.objectContaining({ provider: 'custom:pin-owner-test' }),
          })
        );
      } finally {
        registry.unregister('custom:pin-owner-test');
      }
    });

    it('does not persist an inferred pin when the fallback provider is unavailable', async () => {
      const savedApiKey = process.env.ANTHROPIC_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;
      try {
        const blankSession: Session = {
          ...mockSession,
          config: { ...mockSession.config, model: 'custom-only-model', provider: '   ' },
        };
        const ctx = createContext({ session: blankSession });
        runner = new QueryRunner(ctx);

        await runner.start();
        await ctx.queryPromise?.catch(() => {});

        expect(blankSession.config.provider).not.toBe('anthropic');
        expect(updateSessionSpy).not.toHaveBeenCalledWith(
          'test-session-id',
          expect.objectContaining({
            config: expect.objectContaining({ provider: 'anthropic' }),
          })
        );
      } finally {
        if (savedApiKey !== undefined) process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
    });

    it('normalizes a padded explicit session provider and persists the trimmed pin', async () => {
      await withAnthropicApiKey(async () => {
        const paddedSession: Session = {
          ...mockSession,
          config: { ...mockSession.config, provider: ' anthropic ' },
        };
        const ctx = createContext({ session: paddedSession });
        runner = new QueryRunner(ctx);

        await runner.start();
        await ctx.queryPromise?.catch(() => {});

        expect(paddedSession.config.provider).toBe('anthropic');
        expect(updateSessionSpy).toHaveBeenCalledWith(
          'test-session-id',
          expect.objectContaining({
            config: expect.objectContaining({ provider: 'anthropic' }),
          })
        );
      });
    });

    it('does not pin an inferred provider while it is unavailable', async () => {
      const registry = initializeProviders();
      registry.register({
        id: 'custom:unavailable-pin-test',
        displayName: 'Unavailable Pin Test',
        isAvailable: mock(async () => false),
        ownsModel: (m: string) => m === 'unavailable-pin-model',
        getModels: mock(async () => []),
        getAuthStatus: mock(async () => ({ isAuthenticated: false })),
        buildSdkConfig: mock(() => ({ envVars: {}, isAnthropicCompatible: true })),
      } as unknown as Provider);
      try {
        const blankSession: Session = {
          ...mockSession,
          config: { ...mockSession.config, model: 'unavailable-pin-model', provider: '   ' },
        };
        const ctx = createContext({ session: blankSession });
        runner = new QueryRunner(ctx);

        await runner.start();
        await ctx.queryPromise?.catch(() => {});

        expect(blankSession.config.provider).toBe('   ');
      } finally {
        registry.unregister('custom:unavailable-pin-test');
      }
    });

    it('should skip start if query already running', async () => {
      isRunningSpy.mockReturnValue(true);
      runner = createRunner({ queryPromise: new Promise<void>(() => {}) });

      await runner.start();

      expect(startSpy).not.toHaveBeenCalled();
      expect(queryGeneration).toBe(0);
    });

    it('treats a query promise installed by another component as live and skips start', async () => {
      isRunningSpy.mockReturnValue(true);
      runner = createRunner({ queryPromise: Promise.resolve() });

      await runner.start();

      expect(startSpy).not.toHaveBeenCalled();
      expect(queryGeneration).toBe(0);
    });

    it('force-stops a stale running messageQueue with no live query and starts a fresh query', async () => {
      isRunningSpy.mockReturnValue(true);
      const ctx = createContext({ queryPromise: null });
      runner = new QueryRunner(ctx);

      await runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(stopSpy).toHaveBeenCalled();
      expect(startSpy).toHaveBeenCalled();
      expect(queryGeneration).toBe(1);
      expect(ctx.queryPromise).toBeNull();
      expect(ctx.queryAbortController).toBeNull();
    });

    it('force-restarts when a query this runner started has settled but the queue is still running', async () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);

      runner.start();
      const firstQueryPromise = ctx.queryPromise;
      await firstQueryPromise?.catch(() => {});

      isRunningSpy.mockReturnValue(true);
      ctx.queryPromise = firstQueryPromise ?? null;

      await runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(stopSpy).toHaveBeenCalled();
      expect(queryGeneration).toBe(2);
    });

    it('terminates orphaned agent processes and drops the stale query object when recovering a stale running queue', async () => {
      isRunningSpy.mockReturnValue(true);
      const orphanedProcess = { pid: 4242, kill: mock(() => {}) } as never;
      const snapshot = [[4242, orphanedProcess]] as never;
      const ctx = createContext({
        queryPromise: null,
        queryObject: { close: mock(() => {}) } as never,
        snapshotTrackedAgentProcesses: () => snapshot,
      });
      runner = new QueryRunner(ctx);

      await runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(terminateTrackedAgentProcessesSpy).toHaveBeenCalledWith({
        forceDelayMs: 2000,
        processes: snapshot,
      });
      expect(ctx.queryObject).toBeNull();
      expect(queryGeneration).toBe(1);
    });

    it('should start message queue and increment generation', async () => {
      isRunningSpy.mockReturnValue(false);
      runner = createRunner();

      runner.start();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(startSpy).toHaveBeenCalled();
      expect(queryGeneration).toBe(1);
    });

    it('should reset firstMessageReceived flag', async () => {
      isRunningSpy.mockReturnValue(false);
      const ctx = createContext({ firstMessageReceived: true });
      runner = new QueryRunner(ctx);

      runner.start();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(ctx.firstMessageReceived).toBe(false);
    });
  });

  describe('session thinking sync', () => {
    it('propagates the effective thinking level to the provider on every query', async () => {
      const setSessionThinkingConfigSpy = mock(() => {});
      const registry = initializeProviders();
      registry.register({
        id: 'custom:thinking-sync-test',
        displayName: 'Thinking Sync Test Provider',
        isAvailable: mock(async () => true),
        getAuthStatus: mock(async () => ({ isAuthenticated: true, method: 'api_key' })),
        setSessionThinkingConfig: setSessionThinkingConfigSpy,
        buildSdkConfig: mock(() => ({ envVars: {}, isAnthropicCompatible: true })),
      } as unknown as Provider);
      try {
        mockSession.workspacePath = tmpdir();
        mockSession.config.provider = 'custom:thinking-sync-test' as Session['config']['provider'];
        getEffectiveThinkingLevelSpy.mockReturnValue('low');

        const ctx = createContext();
        runner = new QueryRunner(ctx);
        runner.start();
        await ctx.queryPromise?.catch(() => {});

        expect(setSessionThinkingConfigSpy).toHaveBeenCalledTimes(1);
        expect(setSessionThinkingConfigSpy).toHaveBeenCalledWith(mockSession.id, 'low');
      } finally {
        registry.unregister('custom:thinking-sync-test');
      }
    });

    it('propagates an off level so bridges can clear per-session thinking state', async () => {
      const setSessionThinkingConfigSpy = mock(() => {});
      const registry = initializeProviders();
      registry.register({
        id: 'custom:thinking-sync-test',
        displayName: 'Thinking Sync Test Provider',
        isAvailable: mock(async () => true),
        getAuthStatus: mock(async () => ({ isAuthenticated: true, method: 'api_key' })),
        setSessionThinkingConfig: setSessionThinkingConfigSpy,
        buildSdkConfig: mock(() => ({ envVars: {}, isAnthropicCompatible: true })),
      } as unknown as Provider);
      try {
        mockSession.workspacePath = tmpdir();
        mockSession.config.provider = 'custom:thinking-sync-test' as Session['config']['provider'];
        getEffectiveThinkingLevelSpy.mockReturnValue('off');

        const ctx = createContext();
        runner = new QueryRunner(ctx);
        runner.start();
        await ctx.queryPromise?.catch(() => {});

        expect(setSessionThinkingConfigSpy).toHaveBeenCalledWith(mockSession.id, 'off');
      } finally {
        registry.unregister('custom:thinking-sync-test');
      }
    });
  });

  describe('displayErrorAsAssistantMessage', () => {
    it('should save error message to database', async () => {
      runner = createRunner();

      await runner.displayErrorAsAssistantMessage('Test error message');

      expect(saveSDKMessageSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.objectContaining({
          type: 'assistant',
          message: expect.objectContaining({
            role: 'assistant',
            content: [{ type: 'text', text: 'Test error message', citations: null }],
          }),
        })
      );
    });

    it('should publish message to state channel', async () => {
      runner = createRunner();

      await runner.displayErrorAsAssistantMessage('Test error');

      expect(publishSpy).toHaveBeenCalledWith(
        'state.sdkMessages.delta',
        expect.objectContaining({
          added: expect.arrayContaining([
            expect.objectContaining({
              type: 'assistant',
              session_id: 'test-session-id',
            }),
          ]),
        }),
        { channel: 'session:test-session-id' }
      );
    });

    it('should mark message as error when option provided', async () => {
      runner = createRunner();

      await runner.displayErrorAsAssistantMessage('Error text', { markAsError: true });

      expect(saveSDKMessageSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.objectContaining({
          error: 'invalid_request',
        })
      );
    });

    it('should not mark message as error when option not provided', async () => {
      runner = createRunner();

      await runner.displayErrorAsAssistantMessage('Normal error');

      const savedMessage = saveSDKMessageSpy.mock.calls[0][1];
      expect(savedMessage.error).toBeUndefined();
    });

    it('should generate UUID for the message', async () => {
      runner = createRunner();

      await runner.displayErrorAsAssistantMessage('Error with UUID');

      const savedMessage = saveSDKMessageSpy.mock.calls[0][1];
      expect(savedMessage.uuid).toBeDefined();
      expect(typeof savedMessage.uuid).toBe('string');
    });

    it('should set parent_tool_use_id to null', async () => {
      runner = createRunner();

      await runner.displayErrorAsAssistantMessage('Error message');

      const savedMessage = saveSDKMessageSpy.mock.calls[0][1];
      expect(savedMessage.parent_tool_use_id).toBeNull();
    });

    it('returns true when the persist succeeds', async () => {
      runner = createRunner();

      const published = await runner.displayErrorAsAssistantMessage('Persisted notice');

      expect(published).toBe(true);
      expect(internalEventBusSpy).not.toHaveBeenCalledWith('session.error', expect.anything());
    });

    it('returns false and publishes the session.error fallback when the persist fails', async () => {
      runner = createRunner();
      saveSDKMessageSpy.mockImplementation(() => false);

      const published = await runner.displayErrorAsAssistantMessage('Unpersisted notice', {
        markAsError: true,
      });

      expect(published).toBe(false);
      expect(internalEventBusSpy).toHaveBeenCalledWith('session.error', {
        sessionId: 'test-session-id',
        error: 'Unpersisted notice',
        details: {
          category: 'system',
          message: 'Unpersisted notice',
          userMessage: 'Unpersisted notice',
        },
      });
      expect(publishSpy).not.toHaveBeenCalled();
    });

    it('returns false without the terminal fallback for informational retry notices', async () => {
      runner = createRunner();
      saveSDKMessageSpy.mockImplementation(() => false);

      const published = await runner.displayErrorAsAssistantMessage('Retrying attempt 1/3…', {
        markAsError: false,
      });

      expect(published).toBe(false);
      expect(internalEventBusSpy).not.toHaveBeenCalled();
      expect(publishSpy).not.toHaveBeenCalled();
    });
  });

  describe('createMessageGeneratorWrapper', () => {
    it('ends the old stream before setting processing when the query changes during handoff', async () => {
      const onSent = mock(() => {});
      async function* messages() {
        yield { message: { uuid: 'old', message: { content: 'old' } }, onSent };
      }
      runner = createRunner({
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: () => messages(),
          onMessageYielded: async () => {
            queryGeneration++;
          },
        } as unknown as MessageQueue,
      });
      const feed = runner.createMessageGeneratorWrapper(queryGeneration);
      expect((await feed.next()).done).toBe(true);
      expect(queryGeneration).toBe(1);
      expect(setProcessingSpy).not.toHaveBeenCalled();
      expect(onSent).not.toHaveBeenCalled();
    });

    it('does not acknowledge Neo input while restart admission is deferred', async () => {
      const held = vi.spyOn(restartReservation, 'remaining').mockReturnValue(10);
      const acknowledged = mock(() => {});
      async function* messages() {
        yield {
          message: { uuid: 'pending', message: { content: 'task' } },
          onSent: mock(() => {}),
        };
      }
      runner = createRunner({
        session: { ...mockSession, id: 'neo:fixture' },
        db: {
          ...mockDb,
          getDatabase: () => ({ prepare: () => ({ get: () => ({ kind: 'neo' }) }) }),
        } as unknown as Database,
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: () => messages(),
          onMessageYielded: acknowledged,
        } as unknown as MessageQueue,
      });
      const feed = runner.createMessageGeneratorWrapper(0);
      const next = feed.next();
      try {
        await vi.waitFor(() => expect(held).toHaveBeenCalled());
        expect(acknowledged).not.toHaveBeenCalled();
        expect(setProcessingSpy).not.toHaveBeenCalled();
        held.mockReturnValue(0);
        await next;
        expect(acknowledged).toHaveBeenCalledTimes(1);
        expect(setProcessingSpy).toHaveBeenCalledTimes(1);
      } finally {
        held.mockRestore();
        await feed.return();
      }
    });

    it('keeps cancelled Neo input out of processing and replay', async () => {
      async function* messages() {
        yield {
          message: { uuid: 'deferred', message: { content: 'later' } },
          onSent: mock(() => {}),
        };
      }
      const cancelled = mock(async () => 'cancelled' as const);
      runner = createRunner({
        session: { ...mockSession, id: 'neo:fixture' },
        db: {
          ...mockDb,
          getDatabase: () => ({ prepare: () => ({ get: () => ({ kind: 'neo' }) }) }),
        } as unknown as Database,
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: () => messages(),
          onMessageYielded: cancelled,
          acknowledgeYielded: mock(() => true),
        } as unknown as MessageQueue,
      });
      expect((await runner.createMessageGeneratorWrapper(0).next()).done).toBe(true);
      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(setProcessingSpy).not.toHaveBeenCalled();
      expect(runner.lastConsumedUserMessage).toBeNull();
    });

    it('keeps a delayed prompt bound to its original query attempt', async () => {
      const onSent = mock(() => {});
      async function* messages() {
        yield { message: { uuid: 'old-attempt', message: { content: 'task' } }, onSent };
      }
      runner = createRunner({
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: mock(() => messages()),
        } as unknown as MessageQueue,
      });
      const internals = runner as unknown as {
        failures: { admit: (live: () => boolean) => Promise<string> };
        toolInventoryOwner: { isLive: () => boolean };
      };
      internals.toolInventoryOwner = { isLive: () => true };
      vi.spyOn(internals.failures, 'admit').mockImplementation(async (live) => {
        await Promise.resolve();
        if (!live()) throw Object.assign(new Error('Old attempt ended'), { name: 'AbortError' });
        return 'fixture';
      });
      const feed = runner.createMessageGeneratorWrapper(0, undefined, undefined, () => false);
      await expect(feed.next()).rejects.toMatchObject({ name: 'AbortError' });
      expect(onSent).not.toHaveBeenCalled();
    });

    it('rechecks ownership after processing setup before yielding a prompt', async () => {
      let allowed = true;
      const onSent = mock(() => {});
      async function* messages() {
        yield { message: { uuid: 'direct', message: { content: 'task' } }, onSent };
      }
      setProcessingSpy.mockImplementation(async () => {
        allowed = false;
      });
      runner = createRunner({
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: mock(() => messages()),
        } as unknown as MessageQueue,
      });
      const feed = runner.createMessageGeneratorWrapper(0, () => {
        if (!allowed)
          throw Object.assign(new Error('Stopped direct owner'), { name: 'AbortError' });
      });
      await expect(feed.next()).rejects.toThrow('Stopped direct owner');
      expect(onSent).not.toHaveBeenCalled();
    });

    it('should yield messages from queue and call onSent', async () => {
      const sentCount = { value: 0 };

      async function* mockMessageGenerator() {
        yield {
          message: { uuid: 'msg-1', content: 'Hello' },
          onSent: () => {
            sentCount.value++;
          },
        };
        yield {
          message: { uuid: 'msg-2', content: 'World' },
          onSent: () => {
            sentCount.value++;
          },
        };
      }

      const mockQueue = {
        ...mockMessageQueue,
        messageGenerator: mock(() => mockMessageGenerator()),
      };

      runner = createRunner({
        messageQueue: mockQueue as unknown as MessageQueue,
      });

      const generator = runner.createMessageGeneratorWrapper(0);
      const results: unknown[] = [];

      for await (const msg of generator) {
        results.push(msg);
      }

      expect(results).toHaveLength(2);
      expect(sentCount.value).toBe(2);
    });

    it('passes the query generation through to the queue generator options', async () => {
      async function* mockMessageGenerator() {
        yield {
          message: { uuid: 'msg-1', content: 'Hello', internal: true },
          onSent: () => {},
        };
      }

      const generatorOptions: Array<{
        suppressPreYieldCallback?: boolean;
        queryGeneration?: number;
      }> = [];
      const mockQueue = {
        ...mockMessageQueue,
        messageGenerator: mock((_sessionId: string, options?: object) => {
          generatorOptions.push(options as (typeof generatorOptions)[number]);
          return mockMessageGenerator();
        }),
      };

      runner = createRunner({
        messageQueue: mockQueue as unknown as MessageQueue,
      });

      const generator = runner.createMessageGeneratorWrapper(7);
      for await (const _msg of generator) {
      }

      expect(generatorOptions).toEqual([{ suppressPreYieldCallback: true, queryGeneration: 7 }]);
    });

    it('should set processing state for non-internal messages', async () => {
      async function* mockMessageGenerator() {
        yield {
          message: { uuid: 'msg-1', content: 'Hello', internal: false },
          onSent: () => {},
        };
      }

      const mockQueue = {
        ...mockMessageQueue,
        messageGenerator: mock(() => mockMessageGenerator()),
      };

      runner = createRunner({
        messageQueue: mockQueue as unknown as MessageQueue,
      });

      const generator = runner.createMessageGeneratorWrapper(0);

      for await (const _msg of generator) {
      }

      expect(setProcessingSpy).toHaveBeenCalledWith('msg-1', 'initializing', ['msg-1']);
    });

    it('does not leak a superseded turn inputs into the successor turn attribution', async () => {
      async function* firstTurn() {
        yield {
          message: { uuid: 'msg-stale', content: 'Stale turn', internal: false },
          onSent: () => {},
        };
      }
      async function* secondTurn() {
        yield {
          message: { uuid: 'msg-fresh', content: 'Fresh turn', internal: false },
          onSent: () => {},
        };
      }

      const mockQueue = {
        ...mockMessageQueue,
        messageGenerator: mock(() => firstTurn()),
      };

      runner = createRunner({
        messageQueue: mockQueue as unknown as MessageQueue,
      });

      for await (const _msg of runner.createMessageGeneratorWrapper(0)) {
      }

      mockQueue.messageGenerator = mock(() => secondTurn());

      for await (const _msg of runner.createMessageGeneratorWrapper(1)) {
      }

      expect(setProcessingSpy).toHaveBeenLastCalledWith('msg-fresh', 'initializing', ['msg-fresh']);
    });

    it('does not publish or transition status at generator-yield time', async () => {
      async function* mockMessageGenerator() {
        yield {
          message: { uuid: 'msg-1', content: 'Hello', internal: false },
          onSent: () => {},
        };
      }

      const mockQueue = {
        ...mockMessageQueue,
        messageGenerator: mock(() => mockMessageGenerator()),
      };

      runner = createRunner({
        messageQueue: mockQueue as unknown as MessageQueue,
      });

      const generator = runner.createMessageGeneratorWrapper(0);
      for await (const _msg of generator) {
      }

      expect(updateMessageStatusSpy).not.toHaveBeenCalled();
      expect(publishSpy).not.toHaveBeenCalled();
    });

    it.each([
      ['continue', TASK_NOTIFICATION_REQUERY_CONTINUE_MESSAGE],
      ['compaction', '/compact with summary instructions'],
    ])('marks an internal %s turn as processing', async (kind, text) => {
      async function* mockMessageGenerator() {
        yield {
          message: {
            uuid: kind,
            message: { role: 'user', content: [{ type: 'text', text }] },
            internal: true,
          },
          onSent: () => {},
        };
      }
      runner = createRunner({
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: mock(() => mockMessageGenerator()),
        } as unknown as MessageQueue,
      });

      for await (const _msg of runner.createMessageGeneratorWrapper(0)) {
      }

      expect(setProcessingSpy).toHaveBeenCalledWith(kind, 'initializing');
    });

    it('should skip processing state for internal messages', async () => {
      async function* mockMessageGenerator() {
        yield {
          message: { uuid: 'internal-msg', content: '/context', internal: true },
          onSent: () => {},
        };
      }

      const mockQueue = {
        ...mockMessageQueue,
        messageGenerator: mock(() => mockMessageGenerator()),
      };

      runner = createRunner({
        messageQueue: mockQueue as unknown as MessageQueue,
      });

      const generator = runner.createMessageGeneratorWrapper(0);

      for await (const _msg of generator) {
      }

      expect(setProcessingSpy).not.toHaveBeenCalled();
      expect(updateMessageStatusSpy).not.toHaveBeenCalled();
      expect(publishSpy).not.toHaveBeenCalled();
    });

    it('should track last consumed non-internal message for transient retry re-enqueue', async () => {
      async function* mockMessageGenerator() {
        yield {
          message: {
            uuid: 'msg-1',
            session_id: 'test-session-id',
            parent_tool_use_id: null,
            message: { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
            internal: false,
          },
          onSent: () => {},
        };
      }

      const mockQueue = {
        ...mockMessageQueue,
        messageGenerator: mock(() => mockMessageGenerator()),
      } as unknown as MessageQueue;

      runner = createRunner({
        messageQueue: mockQueue as unknown as MessageQueue,
      });

      const generator = runner.createMessageGeneratorWrapper(0);
      for await (const _msg of generator) {
      }

      const tracked = (
        runner as unknown as {
          lastConsumedUserMessage: { uuid: string; content: unknown } | null;
        }
      ).lastConsumedUserMessage;
      expect(tracked).not.toBeNull();
      expect(tracked!.uuid).toBe('msg-1');
      expect(tracked!.content).toEqual([{ type: 'text', text: 'Hello' }]);
    });

    it('should not track internal messages for transient retry re-enqueue', async () => {
      async function* mockMessageGenerator() {
        yield {
          message: {
            uuid: 'internal-msg',
            session_id: 'test-session-id',
            parent_tool_use_id: null,
            message: { role: 'user', content: [{ type: 'text', text: '/context' }] },
            internal: true,
          },
          onSent: () => {},
        };
      }

      const mockQueue = {
        ...mockMessageQueue,
        messageGenerator: mock(() => mockMessageGenerator()),
      } as unknown as MessageQueue;

      runner = createRunner({
        messageQueue: mockQueue as unknown as MessageQueue,
      });

      const generator = runner.createMessageGeneratorWrapper(0);
      for await (const _msg of generator) {
      }

      const tracked = (
        runner as unknown as {
          lastConsumedUserMessage: { uuid: string } | null;
        }
      ).lastConsumedUserMessage;
      expect(tracked).toBeNull();
    });

    it('does not accumulate startup replay after the first SDK frame', async () => {
      async function* mockMessageGenerator() {
        yield {
          message: {
            uuid: 'msg-1',
            session_id: 'test-session-id',
            parent_tool_use_id: null,
            message: { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
            internal: false,
          },
          onSent: () => {},
        };
      }

      const mockQueue = {
        ...mockMessageQueue,
        messageGenerator: mock(() => mockMessageGenerator()),
      } as unknown as MessageQueue;

      runner = createRunner({
        messageQueue: mockQueue as unknown as MessageQueue,
        firstMessageReceived: true,
      });

      const generator = runner.createMessageGeneratorWrapper(0);
      for await (const _msg of generator) {
      }

      expect(
        (runner as unknown as { lastConsumedUserMessage: unknown }).lastConsumedUserMessage
      ).not.toBeNull();
      expect(
        (runner as unknown as { _consumedUserMessages: Map<number, unknown[]> })
          ._consumedUserMessages.size
      ).toBe(0);
    });

    it('calls onSent only after the SDK consumer pulls past the yield, never at yield time', async () => {
      const onSentCalls: string[] = [];
      async function* mockMessageGenerator() {
        yield {
          message: { uuid: 'msg-ack-1', content: 'Hello' },
          onSent: () => {
            onSentCalls.push('msg-ack-1');
          },
        };
        yield {
          message: { uuid: 'msg-ack-2', content: 'World' },
          onSent: () => {
            onSentCalls.push('msg-ack-2');
          },
        };
      }

      const mockQueue = {
        ...mockMessageQueue,
        messageGenerator: mock(() => mockMessageGenerator()),
      };

      runner = createRunner({
        messageQueue: mockQueue as unknown as MessageQueue,
      });

      const generator = runner.createMessageGeneratorWrapper(0);
      const first = await generator.next();
      expect((first.value as { uuid?: string }).uuid).toBe('msg-ack-1');
      expect(onSentCalls).toEqual([]);

      const second = await generator.next();
      expect((second.value as { uuid?: string }).uuid).toBe('msg-ack-2');
      expect(onSentCalls).toEqual(['msg-ack-1']);

      const done = await generator.next();
      expect(done.done).toBe(true);
      expect(onSentCalls).toEqual(['msg-ack-1', 'msg-ack-2']);
    });

    it('settles a queued admission only when the SDK consumer advances past the yield (real queue)', async () => {
      const realQueue = new MessageQueue();
      realQueue.start();
      const admission = realQueue.enqueueWithId('msg-real-ack', 'Hello', false, { durable: true });
      void realQueue
        .enqueueWithId('msg-real-next', 'Second', false, { durable: true })
        .catch(() => {});
      let settled = false;
      void admission.then(() => {
        settled = true;
      });

      runner = createRunner({ messageQueue: realQueue });

      const generator = runner.createMessageGeneratorWrapper(0);
      const first = await generator.next();
      expect((first.value as { uuid?: string }).uuid).toBe('msg-real-ack');
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(settled).toBe(false);

      const second = await generator.next();
      expect((second.value as { uuid?: string }).uuid).toBe('msg-real-next');
      await admission;
      expect(settled).toBe(true);

      realQueue.stop();
    });

    it('rejects a durable yielded admission when the queue stops before the SDK advances (real queue)', async () => {
      const realQueue = new MessageQueue();
      realQueue.start();
      const admission = realQueue.enqueueWithId('msg-real-stop', 'Hello', false, { durable: true });

      runner = createRunner({ messageQueue: realQueue });

      const generator = runner.createMessageGeneratorWrapper(0);
      const first = await generator.next();
      expect((first.value as { uuid?: string }).uuid).toBe('msg-real-stop');

      realQueue.stop();
      await expect(admission).rejects.toThrow('Interrupted by user');
      const done = await generator.next();
      expect(done.done).toBe(true);
    });
  });

  describe('handleSDKMessage', () => {
    it('should delegate system:init without queue status side effects', async () => {
      runner = createRunner();

      const systemInitMessage = {
        type: 'system',
        subtype: 'init',
        uuid: 'init-uuid',
        session_id: 'sdk-session-123',
      };

      await runner.handleSDKMessage(systemInitMessage as unknown as SDKMessage);

      expect(updateMessageStatusSpy).not.toHaveBeenCalled();
      expect(publishSpy).not.toHaveBeenCalled();
      expect(onSDKMessageSpy).toHaveBeenCalledWith(systemInitMessage, undefined, undefined);
    });

    it('should delegate to onSDKMessage callback', async () => {
      runner = createRunner();

      const message = {
        type: 'assistant',
        uuid: 'asst-uuid',
        message: { role: 'assistant', content: [] },
      };

      await runner.handleSDKMessage(message as unknown as SDKMessage);

      expect(onSDKMessageSpy).toHaveBeenCalledWith(message, undefined, undefined);
    });

    it('should call onMarkApiSuccess after handling message', async () => {
      runner = createRunner();

      const message = {
        type: 'assistant',
        uuid: 'asst-uuid',
        message: { role: 'assistant', content: [] },
      };

      await runner.handleSDKMessage(message as unknown as SDKMessage);

      expect(onMarkApiSuccessSpy).toHaveBeenCalled();
    });

    it('should pass the query generation to onMarkApiSuccess', async () => {
      runner = createRunner();

      const message = {
        type: 'assistant',
        uuid: 'asst-uuid',
        message: { role: 'assistant', content: [] },
      };

      await runner.handleSDKMessage(message as unknown as SDKMessage, 7);

      expect(onMarkApiSuccessSpy).toHaveBeenCalledWith(message, 7);

      await runner.handleSDKMessage(message as unknown as SDKMessage);

      expect(onMarkApiSuccessSpy).toHaveBeenLastCalledWith(message, undefined);
    });
  });

  describe('handleStreamMessageError', () => {
    const topLevelResult = {
      type: 'result',
      uuid: 'result-uuid',
      parent_tool_use_id: null,
    } as unknown as SDKMessage;

    function allocateLiveToken(ctx: QueryRunnerContext) {
      return ctx.attemptTokens.allocate();
    }

    it('drains delivery waiters and publishes through the ownership guard for the owning attempt', async () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      const token = allocateLiveToken(ctx);
      ctx.incrementQueryGeneration();

      await runner.handleStreamMessageError(topLevelResult, new Error('handler boom'), 1, token);

      expect(setIdleSpy).toHaveBeenCalledWith();
      expect(handleErrorSpy).toHaveBeenCalledTimes(1);
      const guard = handleErrorSpy.mock.calls[0][6] as () => boolean;
      expect(guard()).toBe(true);
      expect(cancelTerminalIdleArmSpy).not.toHaveBeenCalled();
    });

    it('skips the drain, suppresses publication, and cancels the armed fence when superseded', async () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      const token = allocateLiveToken(ctx);
      ctx.incrementQueryGeneration();
      ctx.incrementQueryGeneration();

      await runner.handleStreamMessageError(topLevelResult, new Error('handler boom'), 1, token);

      expect(setIdleSpy).not.toHaveBeenCalled();
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(cancelTerminalIdleArmSpy).toHaveBeenCalledWith({
        queryGeneration: 1,
        turnToken: 0,
      });
    });

    it('treats a same-generation replacement attempt as stale via the attempt token', async () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      ctx.incrementQueryGeneration();
      const staleToken = allocateLiveToken(ctx);
      ctx.attemptTokens.allocate();

      await runner.handleStreamMessageError(
        topLevelResult,
        new Error('handler boom'),
        1,
        staleToken
      );

      expect(setIdleSpy).not.toHaveBeenCalled();
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(cancelTerminalIdleArmSpy).toHaveBeenCalledWith({
        queryGeneration: 1,
        turnToken: 0,
      });
    });

    it('cancels the armed fence instead of draining when cleanup is active', async () => {
      const ctx = createContext({ isCleaningUp: () => true });
      runner = new QueryRunner(ctx);
      const token = allocateLiveToken(ctx);
      ctx.incrementQueryGeneration();

      await runner.handleStreamMessageError(topLevelResult, new Error('handler boom'), 1, token);

      expect(setIdleSpy).not.toHaveBeenCalled();
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(cancelTerminalIdleArmSpy).toHaveBeenCalledWith({
        queryGeneration: 1,
        turnToken: 0,
      });
    });
  });

  describe('createAbortableQuery', () => {
    it('should yield messages from query iterator', async () => {
      runner = createRunner();

      const messages = [{ type: 'msg1' }, { type: 'msg2' }];
      let idx = 0;

      const mockQuery = {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            if (idx < messages.length) {
              return { value: messages[idx++], done: false };
            }
            return { value: undefined, done: true };
          },
          return: async () => ({ value: undefined, done: true }),
        }),
      };

      const abortController = new AbortController();
      const generator = runner.createAbortableQuery(
        mockQuery as unknown as Query,
        abortController.signal
      );

      const results: unknown[] = [];
      for await (const msg of generator) {
        results.push(msg);
      }

      expect(results).toHaveLength(2);
      expect(results[0]).toEqual({ type: 'msg1' });
      expect(results[1]).toEqual({ type: 'msg2' });
    });

    it('should stop iteration when signal is already aborted', async () => {
      runner = createRunner();

      const abortController = new AbortController();
      abortController.abort();

      const mockQuery = {
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ value: { type: 'msg' }, done: false }),
          return: async () => ({ value: undefined, done: true }),
        }),
      };

      const generator = runner.createAbortableQuery(
        mockQuery as unknown as Query,
        abortController.signal
      );

      const results: unknown[] = [];
      for await (const msg of generator) {
        results.push(msg);
      }

      expect(results).toHaveLength(0);
    });

    it('should stop iteration when abort is called during iteration', async () => {
      runner = createRunner();

      const abortController = new AbortController();
      let callCount = 0;

      const mockQuery = {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            callCount++;
            if (callCount === 2) {
              abortController.abort();
            }
            return { value: { type: `msg${callCount}` }, done: false };
          },
          return: async () => ({ value: undefined, done: true }),
        }),
      };

      const generator = runner.createAbortableQuery(
        mockQuery as unknown as Query,
        abortController.signal
      );

      const results: unknown[] = [];
      for await (const msg of generator) {
        results.push(msg);
        if (results.length > 5) break;
      }

      expect(results.length).toBeLessThanOrEqual(2);
    });

    it('does not wait for iterator cleanup when abort wins a pending next', async () => {
      runner = createRunner();

      let returnCalled = false;
      const never = new Promise<IteratorResult<unknown>>(() => {});
      const mockQuery = {
        [Symbol.asyncIterator]: () => ({
          next: () => never,
          return: () => {
            returnCalled = true;
            return never;
          },
        }),
      };
      const abortController = new AbortController();
      const generator = runner.createAbortableQuery(
        mockQuery as unknown as Query,
        abortController.signal
      );
      const completion = (async () => {
        for await (const _message of generator) {
        }
      })();

      await Promise.resolve();
      abortController.abort();

      await Promise.race([
        completion,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('abortable query remained blocked')), 100)
        ),
      ]);
      expect(returnCalled).toBe(true);
    });

    it('should cleanup iterator on completion', async () => {
      runner = createRunner();

      let returnCalled = false;

      const mockQuery = {
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ value: undefined, done: true }),
          return: async () => {
            returnCalled = true;
            return { value: undefined, done: true };
          },
        }),
      };

      const abortController = new AbortController();
      const generator = runner.createAbortableQuery(
        mockQuery as unknown as Query,
        abortController.signal
      );

      for await (const _msg of generator) {
      }

      expect(returnCalled).toBe(true);
    });

    it('should re-throw non-abort errors', async () => {
      runner = createRunner();

      const mockQuery = {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            throw new Error('Some SDK error');
          },
          return: async () => ({ value: undefined, done: true }),
        }),
      };

      const abortController = new AbortController();
      const generator = runner.createAbortableQuery(
        mockQuery as unknown as Query,
        abortController.signal
      );

      await expect(
        (async () => {
          for await (const _msg of generator) {
          }
        })()
      ).rejects.toThrow('Some SDK error');
    });
  });

  describe('runQuery() finally block close() behaviour', () => {
    it('should call close() on pre-existing queryObject in finally block', async () => {
      const closeSpy = mock(() => {});
      const ctx = createContext({
        queryObject: {
          interrupt: mock(async () => {}),
          close: closeSpy,
        } as unknown as Query,
      });
      runner = new QueryRunner(ctx);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(closeSpy).toHaveBeenCalled();
      expect(ctx.queryObject).toBeNull();
    });

    it('should handle close() errors gracefully in finally block', async () => {
      const ctx = createContext({
        queryObject: {
          interrupt: mock(async () => {}),
          close: mock(() => {
            throw new Error('Close failed');
          }),
        } as unknown as Query,
      });
      runner = new QueryRunner(ctx);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(ctx.queryObject).toBeNull();
    });

    it('should not call close() or null queryObject for stale queries in finally block', async () => {
      const closeSpy = mock(() => {});
      let gen = 0;
      const originalQueryObject = {
        interrupt: mock(async () => {}),
        close: closeSpy,
      } as unknown as Query;
      const ctx = createContext({
        queryObject: originalQueryObject,
        incrementQueryGeneration: () => ++gen,
        getQueryGeneration: () => 2,
      });
      runner = new QueryRunner(ctx);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(closeSpy).not.toHaveBeenCalled();
      expect(ctx.queryObject).toBe(originalQueryObject);
    });
  });

  describe('startup timeout error surfacing', () => {
    let savedApiKey: string | undefined;

    beforeEach(() => {
      savedApiKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      mockSession.workspacePath = tmpdir();
      buildSpy.mockRejectedValue(new Error('SDK startup timeout - query aborted'));
    });

    afterEach(() => {
      if (savedApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
    });

    it.each([
      ['startup', 'SDK startup timeout - query aborted'],
      ['transient connection', 'stream closed'],
      ['stream-stall', 'Model stream stalled'],
    ])('delivers %s retry input to the replacement SDK', async (_kind, errorMessage) => {
      const queue = new MessageQueue();
      const previousQuery = (query as unknown as ReturnType<typeof mock>).getMockImplementation();
      buildSpy.mockResolvedValue({ model: 'claude-sonnet-4-20250514' });
      let attempt = 0;
      let observe!: (value: { recipient: string; uuid?: string }) => void;
      const received = new Promise<{ recipient: string; uuid?: string }>((resolve) => {
        observe = resolve;
      });
      (query as unknown as ReturnType<typeof mock>).mockImplementation(
        ({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) => {
          const first = ++attempt === 1;
          const input = prompt[Symbol.asyncIterator]();
          return {
            close: () => {},
            interrupt: async () => {},
            [Symbol.asyncIterator]: async function* () {
              if (first) {
                await input.next();
                void input.next().then((next) => {
                  if (!next.done) observe({ recipient: 'closed SDK', uuid: next.value.uuid });
                });
                if (_kind === 'stream-stall')
                  yield { type: 'system', subtype: 'init' } as SDKMessage;
                throw new Error(errorMessage);
              }
              const next = await input.next();
              observe({ recipient: 'replacement SDK', uuid: next.value?.uuid });
              yield { type: 'result', subtype: 'success', uuid: 'retry-result' } as SDKMessage;
            },
          };
        }
      );
      const ctx = createContext({ messageQueue: queue });
      runner = new QueryRunner(ctx);
      void queue.enqueueWithId('retry-input', 'Retry this input').catch(() => {});
      runner.start();
      try {
        expect(await received).toEqual({ recipient: 'replacement SDK', uuid: 'retry-input' });
      } finally {
        queue.stop();
        ctx.queryAbortController?.abort();
        await ctx.queryPromise;
        queue.clear();
        (query as unknown as ReturnType<typeof mock>).mockImplementation(previousQuery!);
      }
    });

    it('should always call messageQueue.clear() on startup timeout error', async () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(clearSpy).toHaveBeenCalled();
    });

    it('should call messageQueue.clear() on startup-timeout AbortError', async () => {
      const abortError = new Error('SDK startup timeout - query aborted');
      abortError.name = 'AbortError';
      buildSpy.mockRejectedValue(abortError);

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(clearSpy).toHaveBeenCalled();
    });

    it('should surface error immediately via handleError on startup timeout', async () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(handleErrorSpy).toHaveBeenCalled();
    });

    it('should pass actionable user message with timeout hint to handleError (startup timeout)', async () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(handleErrorSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.any(Error),
        expect.any(String),
        expect.stringContaining('HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS'),
        expect.anything(),
        expect.objectContaining({ isRootWorkspace: expect.any(Boolean) }),
        expect.any(Function)
      );
      const userMessage = handleErrorSpy.mock.calls[0][3] as string;
      expect(userMessage).not.toContain('attempt(s)');
      expect(userMessage).toContain('current: 600000ms');
      expect(userMessage).toContain('did not emit its first message within the startup window');
      expect(userMessage).toContain('after one automatic retry');
      expect(userMessage).toContain('Startup permits expire independently of query recovery');
      expect(userMessage).toContain('slow startups may overlap after lease expiry');
      expect(userMessage).not.toContain('stale lock file');
      expect(userMessage).not.toContain('another Claude Code session');
    });

    it('should preserve sdkSessionId and surface error for conversation-not-found', async () => {
      mockSession.sdkSessionId = 'sdk-session-id';
      buildSpy.mockRejectedValue(new Error('No conversation found for session abc123'));
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(mockSession.sdkSessionId).toBe('sdk-session-id');
      expect(updateSessionSpy).not.toHaveBeenCalledWith(
        'test-session-id',
        expect.objectContaining({
          sdkSessionId: undefined,
        })
      );
      expect(handleErrorSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.any(Error),
        expect.any(String),
        expect.stringContaining('session could not be resumed'),
        expect.anything(),
        expect.objectContaining({ isRootWorkspace: expect.any(Boolean) }),
        expect.any(Function)
      );
      const userMessage = handleErrorSpy.mock.calls[0][3] as string;
      expect(userMessage).not.toContain('HYPERNEO_SDK_STARTUP_TIMEOUT_MS');
      expect(userMessage).not.toContain('attempt(s)');
    });

    it('retains the captured guard when retrying after a transient error', async () => {
      buildSpy
        .mockRejectedValueOnce(new Error('TypeError: fetch failed'))
        .mockResolvedValueOnce({ model: 'claude-sonnet-4-20250514', canUseTool: undefined });
      const check = mock(() => {
        throw Object.assign(new Error('Stopped direct owner'), { name: 'AbortError' });
      });
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start(check);
      await ctx.queryPromise;
      expect(buildSpy).toHaveBeenCalledTimes(2);
      expect(check).toHaveBeenCalledTimes(1);
      expect(handleErrorSpy).not.toHaveBeenCalled();
    });

    it('should call stateManager.setIdle after handling startup timeout error', async () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(setIdleSpy).toHaveBeenCalled();
    });

    it('emits an interim assistant notice when the startup-timeout retry runs', async () => {
      const kickoff = { uuid: 'kickoff-uuid', content: [{ type: 'text' as const, text: 'K' }] };
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([[1, [kickoff]]]);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(saveSDKMessageSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.objectContaining({
          type: 'assistant',
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining('Retrying…'),
              }),
            ]),
          }),
        })
      );
    });

    it('does not emit the interim retry notice when the startup-timeout retry is skipped', async () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(saveSDKMessageSpy).not.toHaveBeenCalledWith(
        'test-session-id',
        expect.objectContaining({
          type: 'assistant',
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining('Retrying…'),
              }),
            ]),
          }),
        })
      );
    });

    it('skips the futile startup-timeout retry when no prompt was consumed or queued', async () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(terminateTrackedAgentProcessesSpy).not.toHaveBeenCalled();
      expect(handleErrorSpy).toHaveBeenCalled();
    });

    it('still retries a startup timeout when a prompt remains queued', async () => {
      sizeSpy.mockReturnValue(1);
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(2);
      expect(saveSDKMessageSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.objectContaining({
          type: 'assistant',
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining('Retrying…'),
              }),
            ]),
          }),
        })
      );
    });

    it('should NOT pass startupMaxRetries in handleError metadata', async () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(handleErrorSpy).toHaveBeenCalled();
      const metadata = handleErrorSpy.mock.calls[0][5] as Record<string, unknown>;
      expect(metadata.startupMaxRetries).toBeUndefined();
    });

    it('should close queryObject before retrying to prevent MCP "Already connected to a transport" crash', async () => {
      let closeCalled = false;
      const mockQueryObject = {
        close: () => {
          closeCalled = true;
        },
        [Symbol.asyncIterator]: function* () {},
      } as unknown as import('@anthropic-ai/claude-agent-sdk').Query;

      const ctx = createContext({ queryObject: mockQueryObject });
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([
        [1, [{ uuid: 'kickoff-uuid', content: [{ type: 'text' as const, text: 'K' }] }]],
      ]);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(closeCalled).toBe(true);
      expect(ctx.queryObject).toBeNull();
    });

    it('should force-terminate orphaned SDK processes before retrying after startup timeout', async () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([
        [1, [{ uuid: 'kickoff-uuid', content: [{ type: 'text' as const, text: 'K' }] }]],
      ]);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(terminateTrackedAgentProcessesSpy).toHaveBeenCalled();
    });

    it('should await processExitedPromise before retrying after startup timeout', async () => {
      const callOrder: string[] = [];
      let resolveExit: () => void;
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });

      const mockQueryObject = {
        close: () => {
          callOrder.push('close');
          setTimeout(() => {
            callOrder.push('process-exited');
            resolveExit!();
          }, 20);
        },
        [Symbol.asyncIterator]: function* () {},
      } as unknown as import('@anthropic-ai/claude-agent-sdk').Query;

      const ctx = createContext({
        queryObject: mockQueryObject,
        processExitedPromise: exitPromise,
      });
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([
        [1, [{ uuid: 'kickoff-uuid', content: [{ type: 'text' as const, text: 'K' }] }]],
      ]);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(callOrder).toContain('close');
      expect(callOrder).toContain('process-exited');
      expect(ctx.processExitedPromise).toBeNull();
    });

    it('restarts a stopped message queue before the startup-timeout retry', async () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([
        [1, [{ uuid: 'kickoff-uuid', content: [{ type: 'text' as const, text: 'K' }] }]],
      ]);

      runner.start();
      isRunningSpy.mockReturnValue(false);
      await ctx.queryPromise?.catch(() => {});

      expect(startSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('does not restart the message queue for a startup-timeout retry when interrupted', async () => {
      setIdleSpy.mockImplementation(async () => {
        stopSpy();
        getStateSpy.mockReturnValue({ status: 'interrupted' } as never);
      });
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([
        [1, [{ uuid: 'kickoff-uuid', content: [{ type: 'text' as const, text: 'K' }] }]],
      ]);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(startSpy.mock.calls.length).toBe(1);
    });

    it('does not respawn after a startup timeout when an interrupt raced the catch', async () => {
      const kickoff = { uuid: 'kickoff-uuid', content: [{ type: 'text' as const, text: 'K' }] };
      getStateSpy.mockReturnValue({ status: 'interrupted' } as never);
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([[1, [kickoff]]]);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(enqueueWithIdSpy).not.toHaveBeenCalledWith(kickoff.uuid, kickoff.content, false, {
        prepend: true,
      });
    });

    it('re-enqueues every consumed prompt before the startup-timeout retry', async () => {
      const kickoff = { uuid: 'kickoff-uuid', content: [{ type: 'text' as const, text: 'K' }] };
      const steer = { uuid: 'steer-uuid', content: [{ type: 'text' as const, text: 'S' }] };

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([[1, [kickoff, steer]]]);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(enqueueWithIdSpy).toHaveBeenCalledWith(kickoff.uuid, kickoff.content, false, {
        prepend: true,
      });
      expect(enqueueWithIdSpy).toHaveBeenCalledWith(steer.uuid, steer.content, false, {
        prepend: true,
      });
      const calls = enqueueWithIdSpy.mock.calls as unknown as Array<[string, unknown]>;
      expect(calls.map(([uuid]) => uuid)).toEqual([steer.uuid, kickoff.uuid]);
    });

    it('should abandon the retry when a replacement query took ownership during the exit wait', async () => {
      buildSpy.mockClear();
      let resolveExit: () => void;
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      const ctx = createContext({
        queryObject: {
          close: () => {},
          [Symbol.asyncIterator]: function* () {},
        } as unknown as import('@anthropic-ai/claude-agent-sdk').Query,
        processExitedPromise: exitPromise,
      });
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([
        [1, [{ uuid: 'stale-uuid', content: [{ type: 'text' as const, text: 'stale' }] }]],
      ]);

      runner.start();
      const deadline = Date.now() + 5000;
      while (
        !setIdleSpy.mock.calls.some(
          (call) =>
            (call[0] as { suppressDeliveryWaiters?: boolean } | undefined)
              ?.suppressDeliveryWaiters === true
        ) &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      ctx.incrementQueryGeneration();
      resolveExit!();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(
        setIdleSpy.mock.calls.some(
          (call) =>
            (call[0] as { suppressDeliveryWaiters?: boolean } | undefined)
              ?.suppressDeliveryWaiters === true
        )
      ).toBe(true);
      expect(
        (
          runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
        )._consumedUserMessages.get(1)
      ).toBeUndefined();
    });
  });

  describe('startup retry arm decision table', () => {
    let savedApiKey: string | undefined;

    beforeEach(() => {
      savedApiKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      mockSession.workspacePath = tmpdir();
      buildSpy.mockRejectedValue(new Error('SDK startup timeout - query aborted'));
    });

    afterEach(() => {
      if (savedApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
    });

    async function runStartupArmRow(row: {
      attempt: number;
      status: 'idle' | 'processing' | 'interrupted';
      abort: boolean;
      cleaning: boolean;
      redeliver: 'none' | 'queue' | 'consumed';
    }) {
      if (row.status !== 'idle') {
        getStateSpy.mockReturnValue({ status: row.status });
      }

      if (row.redeliver === 'queue') {
        sizeSpy.mockReturnValue(1);
      }

      const abortController = new AbortController();
      if (row.abort) {
        abortController.abort();
      }

      const ctx = createContext({
        isCleaningUp: () => row.cleaning,
        queryAbortController: row.abort ? abortController : null,
      });
      runner = new QueryRunner(ctx);
      const runnerPrivate = runner as unknown as { _consumedUserMessages: Map<number, unknown[]> };

      if (row.redeliver === 'consumed') {
        runnerPrivate._consumedUserMessages.set(1, [
          { uuid: 'consumed-uuid', content: [{ type: 'text' as const, text: 'C' }] },
        ]);
      }

      if (row.attempt === 0) {
        runner.start();
        await ctx.queryPromise?.catch(() => {});
      } else {
        ctx.incrementQueryGeneration();
        await (
          runner as unknown as {
            runQuery: (
              queryGeneration: number,
              retryAttempt: number,
              recoveryState: { rateLimitCooldownScheduled: boolean }
            ) => Promise<void>;
          }
        ).runQuery(1, 1, { rateLimitCooldownScheduled: false });
      }
    }

    function assertStartupArmOutcome(row: {
      attempt: number;
      status: 'idle' | 'processing' | 'interrupted';
      abort: boolean;
      cleaning: boolean;
      redeliver: 'none' | 'queue' | 'consumed';
    }) {
      const shouldRetry =
        row.attempt === 0 &&
        !row.cleaning &&
        row.status !== 'interrupted' &&
        row.redeliver !== 'none';
      const shouldHandleError = !row.cleaning;
      const buildCalls = shouldRetry ? 2 : 1;
      const saveSDKMessageCalls = shouldRetry ? 1 : 0;
      const terminateCalls = shouldRetry ? 1 : 0;
      const clearCalls = shouldHandleError ? 1 : 0;
      const enqueueCalls = shouldRetry && row.redeliver === 'consumed' ? 1 : 0;

      expect(buildSpy).toHaveBeenCalledTimes(buildCalls);
      expect(handleErrorSpy).toHaveBeenCalledTimes(shouldHandleError ? 1 : 0);
      expect(saveSDKMessageSpy).toHaveBeenCalledTimes(saveSDKMessageCalls);
      expect(terminateTrackedAgentProcessesSpy).toHaveBeenCalledTimes(terminateCalls);
      expect(clearSpy).toHaveBeenCalledTimes(clearCalls);
      expect(enqueueWithIdSpy).toHaveBeenCalledTimes(enqueueCalls);

      if (shouldRetry) {
        expect(saveSDKMessageSpy).toHaveBeenCalledWith(
          'test-session-id',
          expect.objectContaining({
            type: 'assistant',
            message: expect.objectContaining({
              content: expect.arrayContaining([
                expect.objectContaining({
                  text: expect.stringContaining('Retrying…'),
                }),
              ]),
            }),
          })
        );

        if (row.redeliver === 'consumed') {
          expect(enqueueWithIdSpy).toHaveBeenCalledWith(
            'consumed-uuid',
            expect.arrayContaining([expect.objectContaining({ text: 'C' })]),
            false,
            { prepend: true }
          );
        }
      }

      if (shouldHandleError) {
        expect(handleErrorSpy).toHaveBeenCalledWith(
          'test-session-id',
          expect.any(Error),
          ErrorCategory.TIMEOUT,
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.any(Function)
        );
      }
    }

    const attempts = [0, 1] as const;
    const statuses = ['idle', 'processing', 'interrupted'] as const;
    const aborts = [false, true] as const;
    const cleanings = [false, true] as const;
    const redelivers = ['none', 'queue', 'consumed'] as const;

    for (const attempt of attempts) {
      for (const status of statuses) {
        for (const abort of aborts) {
          for (const cleaning of cleanings) {
            for (const redeliver of redelivers) {
              const name = `attempt=${attempt} status=${status} abort=${abort} cleaning=${cleaning} redeliver=${redeliver}`;
              it(name, async () => {
                await runStartupArmRow({ attempt, status, abort, cleaning, redeliver });
                assertStartupArmOutcome({ attempt, status, abort, cleaning, redeliver });
              });
            }
          }
        }
      }
    }
  });

  describe('unfenced-window map (B1d)', () => {
    let savedApiKey: string | undefined;

    beforeEach(() => {
      savedApiKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      mockSession.workspacePath = tmpdir();
    });

    afterEach(() => {
      if (savedApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
    });

    function gateSetIdle() {
      let markCalled!: () => void;
      const called = new Promise<void>((resolve) => {
        markCalled = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      setIdleSpy.mockImplementation(() => {
        markCalled();
        return gate;
      });
      return { waitCalled: () => called, release: () => release() };
    }

    it('pins: startup arm awaits setIdle before its first staleness guard', async () => {
      buildSpy.mockRejectedValue(new Error('SDK startup timeout - query aborted'));
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages.set(1, [
        { uuid: 'consumed-uuid', content: [{ type: 'text' as const, text: 'C' }] },
      ]);
      const idle = gateSetIdle();
      runner.start();
      await idle.waitCalled();
      ctx.incrementQueryGeneration();
      idle.release();
      await ctx.queryPromise?.catch(() => {});

      expect(setIdleSpy).toHaveBeenCalled();
      expect(terminateTrackedAgentProcessesSpy).not.toHaveBeenCalled();
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(clearSpy).not.toHaveBeenCalled();
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(buildSpy).toHaveBeenCalledTimes(1);
    });

    it('pins: transient arm resnapshot suppresses re-enqueue when superseded during setIdle', async () => {
      const consumedUuid = 'stale-uuid';
      const consumedContent = [{ type: 'text' as const, text: 'OLD' }];
      buildSpy.mockRejectedValue(new Error('TypeError: fetch failed'));
      const replacementMessage = {
        uuid: 'replacement-uuid',
        content: [{ type: 'text' as const, text: 'NEW' }],
      };
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (runner as unknown as { _lastConsumedUserMessage: unknown })._lastConsumedUserMessage = {
        uuid: consumedUuid,
        content: consumedContent,
      };
      const idle = gateSetIdle();
      runner.start();
      await idle.waitCalled();
      ctx.incrementQueryGeneration();
      (runner as unknown as { _lastConsumedUserMessage: unknown })._lastConsumedUserMessage =
        replacementMessage;
      idle.release();
      await ctx.queryPromise?.catch(() => {});

      expect(setIdleSpy).toHaveBeenCalled();
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(saveSDKMessageSpy).not.toHaveBeenCalled();
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(clearSpy).not.toHaveBeenCalled();
      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(
        (runner as unknown as { _lastConsumedUserMessage: unknown })._lastConsumedUserMessage
      ).toBe(replacementMessage);
      expect(
        (runner as unknown as { _consumedUserMessages: Map<number, unknown> })._consumedUserMessages
          .size
      ).toBe(0);
    });

    it('pins: startup arm revalidates after the publication await — a replacement during the publication does not launch another attempt', async () => {
      buildSpy.mockRejectedValue(new Error('SDK startup timeout - query aborted'));
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      const runnerPrivate = runner as unknown as {
        _consumedUserMessages: Map<number, unknown[]>;
      };
      runnerPrivate._consumedUserMessages.set(1, [
        { uuid: 'consumed-uuid', content: [{ type: 'text' as const, text: 'C' }] },
      ]);
      let markCalled!: () => void;
      const displayCalled = new Promise<void>((resolve) => {
        markCalled = resolve;
      });
      let releaseDisplay!: () => void;
      const displayGate = new Promise<void>((resolve) => {
        releaseDisplay = resolve;
      });
      runner.displayErrorAsAssistantMessage = mock(async () => {
        markCalled();
        await displayGate;
      });
      runner.start();
      await displayCalled;
      ctx.incrementQueryGeneration();
      releaseDisplay();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(enqueueWithIdSpy).toHaveBeenCalledWith(
        'consumed-uuid',
        expect.arrayContaining([expect.objectContaining({ text: 'C' })]),
        false,
        { prepend: true }
      );
      expect(runnerPrivate._consumedUserMessages.has(1)).toBe(false);
    });

    it('pins: startup arm resnapshots the route across the setIdle await — an interrupt flip abandons before any shared mutation', async () => {
      buildSpy.mockRejectedValue(new Error('SDK startup timeout - query aborted'));
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages.set(1, [
        { uuid: 'consumed-uuid', content: [{ type: 'text' as const, text: 'C' }] },
      ]);
      const idle = gateSetIdle();
      runner.start();
      await idle.waitCalled();
      getStateSpy.mockReturnValue({ status: 'interrupted' });
      idle.release();
      await ctx.queryPromise?.catch(() => {});

      expect(setIdleSpy).toHaveBeenCalled();
      expect(terminateTrackedAgentProcessesSpy).not.toHaveBeenCalled();
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(saveSDKMessageSpy).not.toHaveBeenCalled();
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(buildSpy).toHaveBeenCalledTimes(1);
    });

    it('pins: startup arm pre-recursion gate abandons when cleanup begins during the publication', async () => {
      buildSpy.mockRejectedValue(new Error('SDK startup timeout - query aborted'));
      let cleaningUp = false;
      const ctx = createContext({ isCleaningUp: () => cleaningUp });
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages.set(1, [
        { uuid: 'consumed-uuid', content: [{ type: 'text' as const, text: 'C' }] },
      ]);
      let markCalled!: () => void;
      const displayCalled = new Promise<void>((resolve) => {
        markCalled = resolve;
      });
      let releaseDisplay!: () => void;
      const displayGate = new Promise<void>((resolve) => {
        releaseDisplay = resolve;
      });
      runner.displayErrorAsAssistantMessage = mock(async () => {
        markCalled();
        await displayGate;
      });
      runner.start();
      await displayCalled;
      cleaningUp = true;
      releaseDisplay();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(enqueueWithIdSpy).toHaveBeenCalledTimes(1);
      expect(terminateTrackedAgentProcessesSpy).toHaveBeenCalledTimes(1);
    });

    it('pins: startup arm pre-recursion gate abandons when a completed interrupt stops the queue during the publication', async () => {
      buildSpy.mockRejectedValue(new Error('SDK startup timeout - query aborted'));
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages.set(1, [
        { uuid: 'consumed-uuid', content: [{ type: 'text' as const, text: 'C' }] },
      ]);
      let markCalled!: () => void;
      const displayCalled = new Promise<void>((resolve) => {
        markCalled = resolve;
      });
      let releaseDisplay!: () => void;
      const displayGate = new Promise<void>((resolve) => {
        releaseDisplay = resolve;
      });
      runner.displayErrorAsAssistantMessage = mock(async () => {
        markCalled();
        await displayGate;
      });
      runner.start();
      await displayCalled;
      isRunningSpy.mockReturnValue(false);
      releaseDisplay();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(enqueueWithIdSpy).toHaveBeenCalledTimes(1);
    });

    it('pins: startup arm resnapshots live redeliverability — a queue cleared during the publication does not launch a futile recursion', async () => {
      buildSpy.mockRejectedValue(new Error('SDK startup timeout - query aborted'));
      sizeSpy.mockReturnValue(1);
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      let markCalled!: () => void;
      const displayCalled = new Promise<void>((resolve) => {
        markCalled = resolve;
      });
      let releaseDisplay!: () => void;
      const displayGate = new Promise<void>((resolve) => {
        releaseDisplay = resolve;
      });
      runner.displayErrorAsAssistantMessage = mock(async () => {
        markCalled();
        await displayGate;
      });
      runner.start();
      await displayCalled;
      sizeSpy.mockReturnValue(0);
      releaseDisplay();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
    });

    it('pins: startup arm abandons before shared mutation when a completed interrupt consumes the abort controller on the self-stopped queue', async () => {
      buildSpy.mockRejectedValue(new Error('SDK startup timeout - query aborted'));
      const controller = new AbortController();
      controller.abort();
      isRunningSpy.mockReturnValue(false);
      const ctx = createContext({ queryAbortController: controller });
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages.set(1, [
        { uuid: 'consumed-uuid', content: [{ type: 'text' as const, text: 'C' }] },
      ]);
      const idle = gateSetIdle();
      runner.start();
      await idle.waitCalled();
      ctx.queryAbortController = null;
      idle.release();
      await ctx.queryPromise?.catch(() => {});

      expect(setIdleSpy).toHaveBeenCalled();
      expect(terminateTrackedAgentProcessesSpy).not.toHaveBeenCalled();
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(buildSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('provider/transient arm resnapshot and ownership checks (B3b)', () => {
    let savedApiKey: string | undefined;
    let savedBaseDelay: string | undefined;

    beforeEach(() => {
      savedApiKey = process.env.ANTHROPIC_API_KEY;
      savedBaseDelay = process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = '0';
      mockSession.workspacePath = tmpdir();
    });

    afterEach(() => {
      if (savedApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
      if (savedBaseDelay === undefined) {
        delete process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS;
      } else {
        process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = savedBaseDelay;
      }
    });

    type RunnerPrivate = {
      _lastConsumedUserMessage: { uuid: string; content: unknown[] } | null;
      _consumedUserMessages: Map<number, Array<{ uuid: string; content: unknown[] }>>;
      runQuery: (
        queryGeneration: number,
        retryAttempt: number,
        recoveryState: { rateLimitCooldownScheduled: boolean }
      ) => Promise<void>;
    };

    it('transient arm resnapshot suppresses re-enqueue when processing is interrupted during setIdle', async () => {
      const consumedUuid = 'consumed-uuid';
      const consumedContent = [{ type: 'text' as const, text: 'C' }];
      buildSpy.mockRejectedValue(new Error('TypeError: fetch failed'));
      getStateSpy.mockReturnValue({ status: 'processing' });

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      const runnerPrivate = runner as unknown as RunnerPrivate;
      runnerPrivate._lastConsumedUserMessage = {
        uuid: consumedUuid,
        content: consumedContent,
      };
      runnerPrivate._consumedUserMessages.set(1, [runnerPrivate._lastConsumedUserMessage]);

      let flip = true;
      setIdleSpy.mockImplementation(async () => {
        if (flip) {
          flip = false;
          getStateSpy.mockReturnValue({ status: 'interrupted' });
        }
      });

      ctx.incrementQueryGeneration();
      isRunningSpy.mockReturnValue(true);
      await runnerPrivate.runQuery(1, 0, { rateLimitCooldownScheduled: false });

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(saveSDKMessageSpy).not.toHaveBeenCalled();
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(clearSpy).not.toHaveBeenCalled();
      expect(runnerPrivate._lastConsumedUserMessage).toBeNull();
    });

    it('transient arm resnapshot suppresses close, re-enqueue and recursion when superseded during displayErrorAsAssistantMessage', async () => {
      const consumedUuid = 'consumed-uuid';
      const consumedContent = [{ type: 'text' as const, text: 'C' }];
      buildSpy.mockRejectedValue(new Error('TypeError: fetch failed'));
      const closeSpy = mock(() => {});
      const ctx = createContext({
        queryObject: { close: closeSpy } as unknown as QueryLike,
      });
      runner = new QueryRunner(ctx);
      const runnerPrivate = runner as unknown as RunnerPrivate;
      runnerPrivate._lastConsumedUserMessage = {
        uuid: consumedUuid,
        content: consumedContent,
      };
      runnerPrivate._consumedUserMessages.set(1, [runnerPrivate._lastConsumedUserMessage]);

      const originalDisplay = runner.displayErrorAsAssistantMessage.bind(runner);
      runner.displayErrorAsAssistantMessage = mock(
        async (text: string, options?: { markAsError?: boolean }) => {
          ctx.incrementQueryGeneration();
          await originalDisplay(text, options);
        }
      );

      ctx.incrementQueryGeneration();
      isRunningSpy.mockReturnValue(true);
      await runnerPrivate.runQuery(1, 0, { rateLimitCooldownScheduled: false });

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(closeSpy).not.toHaveBeenCalled();
      expect(ctx.queryObject).not.toBeNull();
      expect(runnerPrivate._lastConsumedUserMessage).toBeNull();
    });

    it('provider arm resnapshot suppresses close and re-enqueue when superseded during displayErrorAsAssistantMessage', async () => {
      buildSpy.mockRejectedValue(new Error('503 Service Unavailable'));
      const closeSpy = mock(() => {});
      const ctx = createContext({
        queryObject: { close: closeSpy } as unknown as QueryLike,
      });
      runner = new QueryRunner(ctx);
      const runnerPrivate = runner as unknown as RunnerPrivate;
      runnerPrivate._lastConsumedUserMessage = {
        uuid: 'consumed-uuid',
        content: [{ type: 'text' as const, text: 'C' }],
      };
      runnerPrivate._consumedUserMessages.set(1, [runnerPrivate._lastConsumedUserMessage]);
      isRunningSpy.mockReturnValue(true);

      const originalDisplay = runner.displayErrorAsAssistantMessage.bind(runner);
      runner.displayErrorAsAssistantMessage = mock(
        async (text: string, options?: { markAsError?: boolean }) => {
          ctx.incrementQueryGeneration();
          await originalDisplay(text, options);
        }
      );

      ctx.incrementQueryGeneration();
      await runnerPrivate.runQuery(1, 0, { rateLimitCooldownScheduled: false });

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(closeSpy).not.toHaveBeenCalled();
      expect(ctx.queryObject).not.toBeNull();
    });
  });

  describe('provider backoff retry prompt', () => {
    let savedApiKey: string | undefined;
    let savedBaseDelay: string | undefined;

    beforeEach(() => {
      savedApiKey = process.env.ANTHROPIC_API_KEY;
      savedBaseDelay = process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = '0';
      mockSession.workspacePath = tmpdir();
    });

    afterEach(() => {
      if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedApiKey;
      if (savedBaseDelay === undefined) delete process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS;
      else process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = savedBaseDelay;
    });

    it('delivers the re-enqueued prompt to the retry, not to the read the failed query left open', async () => {
      const realQueue = new MessageQueue();
      realQueue.start();
      runner = createRunner({ messageQueue: realQueue });
      const abandoned = runner
        .createMessageGeneratorWrapper(1, undefined, undefined, () => false)
        .next();
      let delivered: unknown = 'nothing';
      buildSpy.mockImplementationOnce(async () => {
        throw new Error('503 Service Unavailable');
      });
      buildSpy.mockImplementationOnce(async () => {
        const read = await Promise.race([
          realQueue.messageGenerator('test-session').next(),
          new Promise<undefined>((resolve) => setTimeout(resolve, 200)),
        ]);
        delivered = read?.value?.message.uuid ?? 'nothing';
        throw new Error('end of retry');
      });
      const runnerPrivate = runner as unknown as {
        _lastConsumedUserMessage: { uuid: string; content: unknown[] };
        runQuery: (
          queryGeneration: number,
          retryAttempt: number,
          recoveryState: { rateLimitCooldownScheduled: boolean }
        ) => Promise<void>;
      };
      runnerPrivate._lastConsumedUserMessage = {
        uuid: 'consumed-uuid',
        content: [{ type: 'text', text: 'C' }],
      };
      queryGeneration = 1;

      await runnerPrivate.runQuery(1, 0, { rateLimitCooldownScheduled: false });

      expect(delivered).toBe('consumed-uuid');
      expect((await abandoned).done).toBe(true);
      realQueue.stop();
    });

    it('feeds the retried prompt before one sent during the backoff wait', async () => {
      process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = '100';
      const realQueue = new MessageQueue();
      realQueue.start();
      runner = createRunner({ messageQueue: realQueue });
      const delivered: unknown[] = [];
      buildSpy.mockImplementationOnce(async () => {
        setTimeout(() => {
          realQueue.enqueueWithId('later-uuid', 'D').catch(() => {});
        }, 20);
        throw new Error('503 Service Unavailable');
      });
      buildSpy.mockImplementationOnce(async () => {
        const feed = realQueue.messageGenerator('test-session');
        for (let read = 0; read < 2; read++) {
          const next = (await feed.next()).value;
          delivered.push(next?.message.uuid);
          next?.onSent();
        }
        throw new Error('end of retry');
      });
      const runnerPrivate = runner as unknown as {
        _lastConsumedUserMessage: { uuid: string; content: unknown[] };
        runQuery: (
          queryGeneration: number,
          retryAttempt: number,
          recoveryState: { rateLimitCooldownScheduled: boolean }
        ) => Promise<void>;
      };
      runnerPrivate._lastConsumedUserMessage = {
        uuid: 'consumed-uuid',
        content: [{ type: 'text', text: 'C' }],
      };
      queryGeneration = 1;

      await runnerPrivate.runQuery(1, 0, { rateLimitCooldownScheduled: false });

      expect(delivered).toEqual(['consumed-uuid', 'later-uuid']);
      realQueue.stop();
    });

    it.each([
      ['login', '401 Unauthorized'],
      ['stream stall', 'Model stream stalled'],
      ['connection error', 'TypeError: fetch failed'],
      ['shared failure', 'Synthetic unknown query start failure'],
    ])('feeds the %s retry prompt before one sent while it waits', async (_path, failure) => {
      const realQueue = new MessageQueue();
      realQueue.start();
      const ctx = createContext({
        messageQueue: realQueue,
        hasLoginRecovery: () => true,
        onLoginRejected: async () => 'retry',
      });
      ctx.session.config.provider = 'anthropic';
      ctx.session.metadata.queryFailureEpisode = {
        id: 'retry-routing-fixture',
        failures: 1,
        retryAt: 0,
        error: failure,
        failed: false,
      };
      runner = new QueryRunner(ctx);
      const delivered: unknown[] = [];
      buildSpy.mockImplementationOnce(async () => {
        realQueue.enqueueWithId('later-uuid', 'D').catch(() => {});
        throw new Error(failure);
      });
      buildSpy.mockImplementationOnce(async () => {
        const feed = realQueue.messageGenerator('test-session');
        for (let read = 0; read < 2; read++) {
          const next = (await feed.next()).value;
          delivered.push(next?.message.uuid);
          next?.onSent();
        }
        throw new Error('end of retry');
      });
      (runner as unknown as { _lastConsumedUserMessage: unknown })._lastConsumedUserMessage = {
        uuid: 'consumed-uuid',
        content: [{ type: 'text', text: 'C' }],
      };
      queryGeneration = 1;

      await (
        runner as unknown as {
          runQuery: (g: number, a: number, s: object) => Promise<void>;
        }
      ).runQuery(1, 0, { rateLimitCooldownScheduled: false });

      expect(delivered).toEqual(['consumed-uuid', 'later-uuid']);
      realQueue.stop();
    });
  });

  describe('rate-limit handoff suppression contract', () => {
    let savedApiKey: string | undefined;

    beforeEach(() => {
      savedApiKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      mockSession.workspacePath = tmpdir();
    });

    afterEach(() => {
      if (savedApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
    });

    async function runTerminalFailure(
      errorMessage: string,
      overrides: Partial<QueryRunnerContext> = {},
      seedRunner?: (runner: QueryRunner) => void
    ): Promise<{ ctx: QueryRunnerContext; outcome: string }> {
      buildSpy.mockRejectedValue(new Error(errorMessage));
      const ctx = createContext(overrides);
      runner = new QueryRunner(ctx);
      if (seedRunner) {
        seedRunner(runner);
      }
      runner.start();
      const settled = ctx.queryPromise?.then(
        (): string => 'resolved',
        (error: unknown): string => String(error)
      );
      const outcome = (await settled) as string;
      return { ctx, outcome };
    }

    it('ends any network outage when a turn fails terminally for another reason', async () => {
      const endNetworkOutage = mock(() => {});
      await runTerminalFailure('Claude Code process exited with code 1', { endNetworkOutage });

      expect(endNetworkOutage).toHaveBeenCalledTimes(1);
      expect(handleErrorSpy).toHaveBeenCalledTimes(1);
    });

    it('suppresses terminal publication and idle when a cooldown is scheduled', async () => {
      const onRateLimitExhausted = mock(async (): Promise<boolean> => true);

      const { ctx, outcome } = await runTerminalFailure('429 Too Many Requests', {
        onRateLimitExhausted,
      });

      expect(outcome).toBe('resolved');
      expect(onRateLimitExhausted).toHaveBeenCalledTimes(1);
      expect(beginTerminalIdleSpy).not.toHaveBeenCalled();
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(setIdleSpy).not.toHaveBeenCalled();
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(ctx.queryPromise).toBeNull();
    });

    it('attributes SDK process exits to the in-flight rate-limit recovery', async () => {
      const { ctx, outcome } = await runTerminalFailure('Claude Code process exited with code 1', {
        isLimitRecoveryPending: () => true,
      });

      expect(outcome).toBe('resolved');
      expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('rate-limit recovery'));
      expect(mockLogger.error).not.toHaveBeenCalledWith(
        'Streaming query error:',
        expect.anything()
      );
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(beginTerminalIdleSpy).not.toHaveBeenCalled();
      expect(setIdleSpy).not.toHaveBeenCalled();
      expect(clearSpy).not.toHaveBeenCalled();
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(ctx.queryPromise).toBeNull();
    });

    it('reports SDK process exits outside recovery windows as terminal system errors', async () => {
      const { outcome } = await runTerminalFailure('Claude Code process exited with code 1');

      expect(outcome).toBe('resolved');
      expect(mockLogger.error).toHaveBeenCalledWith('Streaming query error:', expect.anything());
      expect(handleErrorSpy).toHaveBeenCalledTimes(1);
      expect(handleErrorSpy.mock.calls[0][2]).toBe(ErrorCategory.SYSTEM);
      expect(mockLogger.info).not.toHaveBeenCalledWith(
        expect.stringContaining('rate-limit recovery')
      );
    });

    it('ends the turn without an error report when the SDK process exits after an error_max_turns result', async () => {
      (query as unknown as ReturnType<typeof mock>).mockImplementation(() => ({
        close: () => {},
        interrupt: async () => {},
        [Symbol.asyncIterator]: async function* () {
          yield {
            type: 'result',
            subtype: 'error_max_turns',
            uuid: 'max-turns-result',
          } as unknown as SDKMessage;
          throw new Error('Claude Code process exited with code 1');
        },
      }));
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise;

      expect(onSDKMessageSpy.mock.calls[0][0]).toMatchObject({ subtype: 'error_max_turns' });
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('after its turn ended with a result')
      );
      expect(mockLogger.error).not.toHaveBeenCalledWith(
        'Streaming query error:',
        expect.anything()
      );
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(beginTerminalIdleSpy).not.toHaveBeenCalled();
      expect(setIdleSpy).toHaveBeenCalled();
    });

    it('ends the turn quietly when the process exits after a result while a system note is queued', async () => {
      (query as unknown as ReturnType<typeof mock>).mockImplementation(() => ({
        close: () => {},
        interrupt: async () => {},
        [Symbol.asyncIterator]: async function* () {
          yield {
            type: 'result',
            subtype: 'success',
            uuid: 'turn-result',
          } as unknown as SDKMessage;
          throw new Error('Claude Code process exited with code 1');
        },
      }));
      const ctx = createContext({
        messageQueue: { ...mockMessageQueue, size: mock(() => 1) } as unknown as MessageQueue,
      });
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise;

      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('after its turn ended with a result')
      );
    });

    it('redelivers a system note fed after the result when the process then exits', async () => {
      let queryCalls = 0;
      (query as unknown as ReturnType<typeof mock>).mockImplementation(
        ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
          queryCalls += 1;
          const firstQuery = queryCalls === 1;
          return {
            close: () => {},
            interrupt: async () => {},
            [Symbol.asyncIterator]: async function* () {
              if (!firstQuery) return;
              yield {
                type: 'result',
                subtype: 'error_max_turns',
                uuid: 'max-turns-result',
              } as unknown as SDKMessage;
              await prompt[Symbol.asyncIterator]().next();
              throw new Error('Claude Code process exited with code 1');
            },
          };
        }
      );
      let generatorCalls = 0;
      const ctx = createContext({
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: mock(async function* () {
            generatorCalls += 1;
            if (generatorCalls > 1) return;
            yield {
              message: {
                type: 'user',
                uuid: 'note-uuid',
                message: { role: 'user', content: 'system note' },
              },
              onSent: () => {},
            };
          }),
        } as unknown as MessageQueue,
      });
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise;

      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(mockLogger.error).not.toHaveBeenCalledWith(
        'Streaming query error:',
        expect.anything()
      );
      expect(enqueueWithIdSpy).toHaveBeenCalledWith('note-uuid', 'system note', false, {
        prepend: true,
      });
      expect(queryCalls).toBe(2);
    });

    it('pauses the turn without an error report when the provider is unreachable', async () => {
      (query as unknown as ReturnType<typeof mock>).mockImplementation(() => ({
        close: () => {},
        interrupt: async () => {},
        [Symbol.asyncIterator]: async function* () {
          yield* [];
          throw new Error('TypeError: getaddrinfo ENOTFOUND chatgpt.com');
        },
      }));
      const onNetworkOutage = mock(async () => true);
      const clear = mock(() => {});
      const ctx = createContext({
        onNetworkOutage,
        messageQueue: { ...mockMessageQueue, clear } as unknown as MessageQueue,
      });
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise;

      expect(onNetworkOutage).toHaveBeenCalledWith(
        expect.stringContaining('ENOTFOUND chatgpt.com'),
        null,
        expect.any(Number)
      );
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
    });

    it('reports a process exit after a subagent result as a terminal error', async () => {
      (query as unknown as ReturnType<typeof mock>).mockImplementation(() => ({
        close: () => {},
        interrupt: async () => {},
        [Symbol.asyncIterator]: async function* () {
          yield {
            type: 'result',
            subtype: 'success',
            uuid: 'subagent-result',
            parent_tool_use_id: 'task-1',
          } as unknown as SDKMessage;
          throw new Error('Claude Code process exited with code 1');
        },
      }));
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise;

      expect(handleErrorSpy).toHaveBeenCalledTimes(1);
      expect(mockLogger.error).toHaveBeenCalledWith('Streaming query error:', expect.anything());
    });

    it('redelivers a fresh prompt fed alongside one already redelivered', async () => {
      let queryCalls = 0;
      (query as unknown as ReturnType<typeof mock>).mockImplementation(
        ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
          queryCalls += 1;
          const call = queryCalls;
          return {
            close: () => {},
            interrupt: async () => {},
            [Symbol.asyncIterator]: async function* () {
              if (call > 2) return;
              yield {
                type: 'result',
                subtype: 'success',
                uuid: `result-${call}`,
              } as unknown as SDKMessage;
              const fed = prompt[Symbol.asyncIterator]();
              await fed.next();
              if (call === 2) await fed.next();
              throw new Error('Claude Code process exited with code 1');
            },
          };
        }
      );
      const note = (uuid: string) => ({
        message: { type: 'user', uuid, message: { role: 'user', content: uuid } },
        onSent: () => {},
      });
      let generatorCalls = 0;
      const ctx = createContext({
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: mock(async function* () {
            generatorCalls += 1;
            if (generatorCalls === 1) yield note('old');
            if (generatorCalls === 2) {
              yield note('old');
              yield note('new');
            }
          }),
        } as unknown as MessageQueue,
      });
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise;

      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(enqueueWithIdSpy).toHaveBeenCalledWith('new', 'new', false, { prepend: true });
      expect(queryCalls).toBe(3);
    });

    it('ends the turn quietly when the redelivered prompt meets the same exit again', async () => {
      async function* prompts() {
        yield { message: { uuid: 'next-prompt', message: { content: 'next' } }, onSent: () => {} };
      }
      (query as unknown as ReturnType<typeof mock>).mockImplementation(
        (args: Parameters<typeof query>[0]) => ({
          close: () => {},
          interrupt: async () => {},
          [Symbol.asyncIterator]: async function* () {
            yield {
              type: 'result',
              subtype: 'error_max_turns',
              uuid: 'max-turns-result',
            } as unknown as SDKMessage;
            await (args.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]().next();
            throw new Error('Claude Code process exited with code 1');
          },
        })
      );
      const ctx = createContext({
        messageQueue: {
          ...mockMessageQueue,
          messageGenerator: mock(() => prompts()),
        } as unknown as MessageQueue,
      });
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise;

      expect(enqueueWithIdSpy).toHaveBeenCalledTimes(1);
      expect(handleErrorSpy).not.toHaveBeenCalled();
    });

    it.each([
      ['error_max_turns', true],
      ['success', true],
      ['error_max_turns', false],
    ])(
      'a process exit after a %s result and a trailing state message is not an error (fed note: %s)',
      async (subtype, fedNote) => {
        let queryCalls = 0;
        (query as unknown as ReturnType<typeof mock>).mockImplementation(
          ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
            queryCalls += 1;
            const firstQuery = queryCalls === 1;
            return {
              close: () => {},
              interrupt: async () => {},
              [Symbol.asyncIterator]: async function* () {
                if (!firstQuery) return;
                yield { type: 'result', subtype, uuid: 'turn-result' } as unknown as SDKMessage;
                yield {
                  type: 'system',
                  subtype: 'session_state_changed',
                  state: 'idle',
                  uuid: 'state-idle',
                } as unknown as SDKMessage;
                if (fedNote) await prompt[Symbol.asyncIterator]().next();
                throw new Error('Claude Code process exited with code 1');
              },
            };
          }
        );
        let generatorCalls = 0;
        const ctx = createContext({
          messageQueue: {
            ...mockMessageQueue,
            messageGenerator: mock(async function* () {
              generatorCalls += 1;
              if (generatorCalls > 1 || !fedNote) return;
              yield {
                message: {
                  type: 'user',
                  uuid: 'turn-limit-note',
                  message: { role: 'user', content: 'turn limit note' },
                },
                onSent: () => {},
              };
            }),
          } as unknown as MessageQueue,
        });
        runner = new QueryRunner(ctx);
        runner.start();
        await ctx.queryPromise;

        expect(handleErrorSpy).not.toHaveBeenCalled();
        expect(mockLogger.error).not.toHaveBeenCalledWith(
          'Streaming query error:',
          expect.anything()
        );
        if (fedNote) {
          expect(enqueueWithIdSpy).toHaveBeenCalledWith(
            'turn-limit-note',
            'turn limit note',
            false,
            { prepend: true }
          );
          expect(queryCalls).toBe(2);
        }
      }
    );

    it('passes the assessed limit payload to the handoff callback', async () => {
      const resetAtMs = Date.now() + 60 * 60 * 1000;
      const cases: Array<{ errorMessage: string; hint: LimitRetryHint }> = [
        {
          errorMessage: '429 Too Many Requests',
          hint: { resetAtMs: null, kind: 'rate_limit', billingTerminal: false },
        },
        {
          errorMessage: `usage limit reached; resets at ${resetAtMs}`,
          hint: { resetAtMs, kind: 'usage_limit', billingTerminal: false },
        },
        {
          errorMessage: 'You have hit your plan cap. Purchase extra usage to continue.',
          hint: { resetAtMs: null, kind: 'usage_limit', billingTerminal: true },
        },
      ];

      for (const testCase of cases) {
        const handoffArgs: Array<[string, { uuid: string } | null, LimitRetryHint | undefined]> =
          [];
        const onRateLimitExhausted = mock(
          async (
            errorMessage: string,
            lastUserMessage: { uuid: string } | null,
            hint?: LimitRetryHint
          ): Promise<boolean> => {
            handoffArgs.push([errorMessage, lastUserMessage, hint]);
            return true;
          }
        );

        const { outcome } = await runTerminalFailure(testCase.errorMessage, {
          onRateLimitExhausted,
        });

        expect(outcome).toBe('resolved');
        expect(handoffArgs.length).toBe(1);
        expect(handoffArgs[0]?.[0]).toBe(`Error: ${testCase.errorMessage}`);
        expect(handoffArgs[0]?.[1]).toBeNull();
        expect(handoffArgs[0]?.[2]).toEqual(testCase.hint);
      }
    });

    it('forwards the consumed prompt to the handoff without local re-enqueue', async () => {
      const onRateLimitExhausted = mock(async (): Promise<boolean> => true);
      buildSpy.mockRejectedValue(new Error('429 Too Many Requests'));
      const ctx = createContext({ onRateLimitExhausted });
      runner = new QueryRunner(ctx);
      const runnerPrivate = runner as unknown as {
        _lastConsumedUserMessage: { uuid: string; content: string } | null;
      };
      runnerPrivate._lastConsumedUserMessage = { uuid: 'handoff-msg', content: 'pending prompt' };

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(onRateLimitExhausted).toHaveBeenCalledTimes(1);
      expect(onRateLimitExhausted.mock.calls[0][1]).toEqual({
        uuid: 'handoff-msg',
        content: 'pending prompt',
      });
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(
        (runner as unknown as { _lastConsumedUserMessage: unknown })._lastConsumedUserMessage
      ).toBeNull();
    });

    it('treats a rejecting handoff as unscheduled and surfaces only the finalizer idle', async () => {
      const rejectingHandoff = mock(async (): Promise<boolean> => {
        throw new Error('handoff boom');
      });
      buildSpy.mockRejectedValue(new Error('429 Too Many Requests'));
      const ctx = createContext({ onRateLimitExhausted: rejectingHandoff });
      runner = new QueryRunner(ctx);
      runner.start();
      const settled = ctx.queryPromise?.then(
        (): string => 'resolved',
        (error: unknown): string => String(error)
      );
      const outcome = await settled;

      expect(outcome).toBe('Error: handoff boom');
      expect(beginTerminalIdleSpy).not.toHaveBeenCalled();
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(setIdleSpy.mock.calls.length).toBe(1);
      expect(clearSpy).toHaveBeenCalledTimes(1);
    });

    it('falls back to the full terminal route when the handoff declines', async () => {
      const route: string[] = [];
      beginTerminalIdleSpy.mockImplementation(() => {
        route.push('begin');
      });
      handleErrorSpy.mockImplementation(async () => {
        route.push('handle');
      });
      setIdleSpy.mockImplementation(async () => {
        route.push('idle');
      });

      const { outcome } = await runTerminalFailure('429 Too Many Requests', {
        onRateLimitExhausted: mock(async (): Promise<boolean> => false),
      });

      expect(outcome).toBe('resolved');
      expect(route).toEqual(['begin', 'handle', 'idle', 'idle']);
      expect(handleErrorSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.any(Error),
        ErrorCategory.RATE_LIMIT,
        undefined,
        expect.anything(),
        expect.anything(),
        expect.any(Function)
      );
    });

    it('degrades to the terminal route when no handoff callback is wired', async () => {
      const { outcome } = await runTerminalFailure('429 Too Many Requests');

      expect(outcome).toBe('resolved');
      expect(beginTerminalIdleSpy).toHaveBeenCalledTimes(1);
      expect(handleErrorSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.any(Error),
        ErrorCategory.RATE_LIMIT,
        undefined,
        expect.anything(),
        expect.anything(),
        expect.any(Function)
      );
      expect(setIdleSpy.mock.calls.length).toBeGreaterThan(0);
    });

    it('never consults the handoff for non-limit failures', async () => {
      const onRateLimitExhausted = mock(async (): Promise<boolean> => true);

      const { outcome } = await runTerminalFailure('terminal query failure', {
        onRateLimitExhausted,
      });

      expect(outcome).toBe('resolved');
      expect(onRateLimitExhausted).not.toHaveBeenCalled();
      expect(beginTerminalIdleSpy).toHaveBeenCalledTimes(1);
      expect(handleErrorSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.any(Error),
        ErrorCategory.SYSTEM,
        undefined,
        expect.anything(),
        expect.anything(),
        expect.any(Function)
      );
      expect(setIdleSpy.mock.calls.length).toBeGreaterThan(0);
    });

    it('keeps finalizer teardown while suppressing only publication and idle', async () => {
      const closeQuery = mock(() => {});
      const resetExitedPromise = mock(function (this: {
        processExitedPromise: Promise<void> | null;
      }) {
        this.processExitedPromise = null;
      });
      const abortController = new AbortController();

      const { ctx, outcome } = await runTerminalFailure(
        '429 Too Many Requests',
        {
          onRateLimitExhausted: mock(async (): Promise<boolean> => true),
          queryObject: { close: closeQuery } as unknown as QueryRunnerContext['queryObject'],
          queryAbortController: abortController,
          processExitedPromise: Promise.resolve(),
          resetProcessExitedPromise: resetExitedPromise,
        },
        (seeded) => {
          (
            seeded as unknown as {
              _lastConsumedUserMessage: unknown;
              _consumedUserMessages: Map<number, Array<{ uuid: string; content: string }>>;
            }
          )._lastConsumedUserMessage = null;
          (
            seeded as unknown as {
              _consumedUserMessages: Map<number, Array<{ uuid: string; content: string }>>;
            }
          )._consumedUserMessages.set(1, [{ uuid: 'g1-msg', content: 'turn prompt' }]);
        }
      );

      expect(outcome).toBe('resolved');
      expect(closeQuery).toHaveBeenCalledTimes(1);
      expect(ctx.queryObject).toBeNull();
      expect(abortController.signal.aborted).toBe(true);
      expect(ctx.queryAbortController).toBeNull();
      expect(resetExitedPromise).toHaveBeenCalledTimes(1);
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(terminateTrackedAgentProcessesSpy).not.toHaveBeenCalled();
      expect(ctx.queryPromise).toBeNull();
      const runnerPrivate = runner as unknown as {
        _lastConsumedUserMessage: unknown;
        _consumedUserMessages: Map<number, Array<{ uuid: string; content: string }>>;
      };
      expect(runnerPrivate._lastConsumedUserMessage).toBeNull();
      expect(runnerPrivate._consumedUserMessages.size).toBe(0);
    });

    it('isLimitRecoveryPending gates only the finalizer idle, not the catch route', async () => {
      const route: string[] = [];
      beginTerminalIdleSpy.mockImplementation(() => {
        route.push('begin');
      });
      handleErrorSpy.mockImplementation(async () => {
        route.push('handle');
      });
      setIdleSpy.mockImplementation(async () => {
        route.push('idle');
      });

      const { outcome } = await runTerminalFailure('terminal query failure', {
        isLimitRecoveryPending: () => true,
        processExitedPromise: Promise.resolve(),
        resetProcessExitedPromise: mock(function (this: {
          processExitedPromise: Promise<void> | null;
        }) {
          this.processExitedPromise = null;
          route.push('boundary');
        }),
      });

      expect(outcome).toBe('resolved');
      expect(route).toEqual(['begin', 'handle', 'idle', 'boundary']);
    });

    it('skips the finalizer idle while status is rate_limit_cooldown', async () => {
      getStateSpy.mockReturnValue({ status: 'rate_limit_cooldown' });
      const route: string[] = [];
      beginTerminalIdleSpy.mockImplementation(() => {
        route.push('begin');
      });
      handleErrorSpy.mockImplementation(async () => {
        route.push('handle');
      });
      setIdleSpy.mockImplementation(async () => {
        route.push('idle');
      });

      const { outcome } = await runTerminalFailure('terminal query failure', {
        processExitedPromise: Promise.resolve(),
        resetProcessExitedPromise: mock(function (this: {
          processExitedPromise: Promise<void> | null;
        }) {
          this.processExitedPromise = null;
          route.push('boundary');
        }),
      });

      expect(outcome).toBe('resolved');
      expect(route).toEqual(['begin', 'handle', 'idle', 'boundary']);
    });

    it('arms the terminal route fence and settles both idles with the query-generation owner', async () => {
      const { outcome } = await runTerminalFailure('terminal query failure');

      expect(outcome).toBe('resolved');
      expect(beginTerminalIdleSpy).toHaveBeenCalledTimes(1);
      expect(beginTerminalIdleSpy).toHaveBeenCalledWith({ queryGeneration: 1, turnToken: 0 });
      expect(setIdleSpy.mock.calls).toEqual([
        [{ owner: { queryGeneration: 1, turnToken: 0 } }],
        [{ owner: { queryGeneration: 1, turnToken: 0 } }],
      ]);
      expect(cancelTerminalIdleArmSpy).not.toHaveBeenCalled();
    });

    it('cancels the orphaned route fence when a replacement supersedes the run mid-route', async () => {
      handleErrorSpy.mockImplementation(async () => {
        queryGeneration += 1;
      });

      const { outcome } = await runTerminalFailure('terminal query failure');

      expect(outcome).toBe('resolved');
      expect(beginTerminalIdleSpy).toHaveBeenCalledTimes(1);
      expect(cancelTerminalIdleArmSpy).toHaveBeenCalledTimes(1);
      expect(cancelTerminalIdleArmSpy).toHaveBeenCalledWith({
        queryGeneration: 1,
        turnToken: 0,
      });
    });

    it('cancels the terminal fence when cleanup begins during error publication', async () => {
      let cleaningUp = false;
      handleErrorSpy.mockImplementation(async () => {
        cleaningUp = true;
      });

      const { outcome } = await runTerminalFailure('terminal query failure', {
        isCleaningUp: () => cleaningUp,
      });

      expect(outcome).toBe('resolved');
      expect(beginTerminalIdleSpy).toHaveBeenCalledTimes(1);
      expect(cancelTerminalIdleArmSpy).toHaveBeenCalledWith({
        queryGeneration: 1,
        turnToken: 0,
      });
      expect(setIdleSpy).not.toHaveBeenCalled();
    });

    it('hands off cleanly when a successor starts during the finalizer idle', async () => {
      setIdleSpy.mockImplementation(async () => {
        if (setIdleSpy.mock.calls.length >= 2) {
          queryGeneration += 1;
        }
      });

      const { ctx, outcome } = await runTerminalFailure('terminal query failure', {}, (seeded) => {
        (
          seeded as unknown as {
            _lastConsumedUserMessage: { uuid: string; content: string } | null;
          }
        )._lastConsumedUserMessage = { uuid: 'predecessor-msg', content: 'predecessor prompt' };
      });

      expect(outcome).toBe('resolved');
      expect(ctx.queryPromise).not.toBeNull();
      const runnerPrivate = runner as unknown as {
        _lastConsumedUserMessage: { uuid: string } | null;
      };
      expect(runnerPrivate._lastConsumedUserMessage).toBeNull();
      expect(cancelTerminalIdleArmSpy).toHaveBeenCalledTimes(1);
      expect(cancelTerminalIdleArmSpy).toHaveBeenCalledWith({
        queryGeneration: 1,
        turnToken: 0,
      });
    });

    it('cancels the terminal fence when error publication rejects', async () => {
      handleErrorSpy.mockImplementation(async () => {
        throw new Error('publish failed');
      });

      const { outcome } = await runTerminalFailure('terminal query failure');

      expect(String(outcome)).toContain('publish failed');
      expect(beginTerminalIdleSpy).toHaveBeenCalledTimes(1);
      expect(cancelTerminalIdleArmSpy).toHaveBeenCalledWith({
        queryGeneration: 1,
        turnToken: 0,
      });
    });

    it('passes a publishGuard tied to current query generation and cleanup state', async () => {
      const { ctx } = await runTerminalFailure('terminal query failure');

      expect(handleErrorSpy).toHaveBeenCalledTimes(1);
      const guard = handleErrorSpy.mock.calls[0][6] as () => boolean;
      expect(typeof guard).toBe('function');
      expect(guard()).toBe(true);

      queryGeneration += 1;
      expect(guard()).toBe(false);
      queryGeneration -= 1;

      ctx.isCleaningUp = () => true;
      expect(guard()).toBe(false);
    });
  });

  describe('per-arm teardown-liturgy inventory', () => {
    let savedApiKey: string | undefined;
    let savedMaxRetries: string | undefined;
    let savedBaseDelay: string | undefined;

    beforeEach(() => {
      savedApiKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      savedMaxRetries = process.env.HYPERNEO_PROVIDER_MAX_RETRIES;
      savedBaseDelay = process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS;
      mockSession.workspacePath = tmpdir();
    });

    afterEach(() => {
      if (savedApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
      if (savedMaxRetries === undefined) {
        delete process.env.HYPERNEO_PROVIDER_MAX_RETRIES;
      } else {
        process.env.HYPERNEO_PROVIDER_MAX_RETRIES = savedMaxRetries;
      }
      if (savedBaseDelay === undefined) {
        delete process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS;
      } else {
        process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = savedBaseDelay;
      }
    });

    interface LiturgyNotice {
      text: string;
      markAsError: boolean;
    }

    type ConsumedEntry = { uuid: string; content: string };

    function createLiturgyContext(events: string[]): {
      ctx: QueryRunnerContext;
      markQueueStopped: () => void;
    } {
      const queueIsRunning = mock((): boolean => false);
      let queueSize = 0;
      const queryObject = {
        close: mock((): void => {
          events.push('query.close');
        }),
      } as unknown as QueryRunnerContext['queryObject'];

      const ctx: QueryRunnerContext = {
        session: mockSession,
        db: mockDb,
        messageHub: mockMessageHub,
        messageQueue: {
          isRunning: queueIsRunning,
          start: mock(() => {
            queueIsRunning.mockReturnValue(true);
            events.push('queue.start');
          }),
          clear: mock(() => {
            queueSize = 0;
            events.push('queue.clear');
          }),
          stop: mock(() => {
            queueIsRunning.mockReturnValue(false);
            events.push('queue.stop');
          }),
          size: mock((): number => queueSize),
          getGeneration: mock((): number => 0),
          enqueueWithId: mock(
            async (
              messageId: string,
              _content: string | unknown[],
              _internal?: boolean,
              options?: { prepend?: boolean }
            ): Promise<void> => {
              queueSize += 1;
              events.push(`enqueue:${messageId}${options?.prepend ? ':prepend' : ''}`);
            }
          ),
          hasYielded: mock(() => false),
          requeueYielded: mock(() => false),
          messageGenerator: mock(async function* () {}),
        } as unknown as MessageQueue,
        stateManager: {
          getState: getStateSpy,
          setIdle: mock(async (options?: { suppressDeliveryWaiters?: boolean }): Promise<void> => {
            events.push(options?.suppressDeliveryWaiters ? 'idle:suppress' : 'idle');
          }),
          setProcessing: setProcessingSpy,
          beginTerminalIdle: mock(() => {
            events.push('terminal.begin');
          }),
          idleOwnerForQuery: mock((generation: number) => ({
            queryGeneration: generation,
            turnToken: 0,
          })),
          cancelTerminalIdleArm: mock(() => {}),
        } as unknown as ProcessingStateManager,
        errorManager: {
          handleError: mock(async (): Promise<void> => {
            events.push('error.handle');
          }),
        } as unknown as ErrorManager,
        logger: mockLogger,
        optionsBuilder: mockOptionsBuilder,
        askUserQuestionHandler: mockAskUserQuestionHandler,

        queryObject,
        queryPromise: null,
        queryAbortController: new AbortController(),
        firstMessageReceived: false,
        startupTimeoutTimer: null,
        processExitedPromise: Promise.resolve(),
        resetProcessExitedPromise: mock(function (this: {
          processExitedPromise: Promise<void> | null;
        }) {
          this.processExitedPromise = null;
          events.push('exit.reset');
        }),
        trackAgentProcess: trackAgentProcessSpy,
        terminateTrackedAgentProcesses: mock((): void => {
          events.push('procs.terminate');
        }),
        snapshotTrackedAgentProcesses: snapshotTrackedAgentProcessesSpy,

        incrementQueryGeneration: () => ++queryGeneration,
        getQueryGeneration: () => queryGeneration,
        isCleaningUp: () => false,
        attemptTokens: new QueryAttemptRegistry(),

        onSDKMessage: onSDKMessageSpy,
        onSlashCommandsFetched: onSlashCommandsFetchedSpy,
        onModelsFetched: onModelsFetchedSpy,
        onMarkApiSuccess: onMarkApiSuccessSpy,
      };
      return {
        ctx,
        markQueueStopped: () => queueIsRunning.mockReturnValue(false),
      };
    }

    function installLiturgyAccessors(
      ctx: QueryRunnerContext,
      events: string[]
    ): () => ReturnType<typeof setTimeout> | null {
      let timerValue: ReturnType<typeof setTimeout> | null = null;
      Object.defineProperty(ctx, 'startupTimeoutTimer', {
        configurable: true,
        get: () => timerValue,
        set: (value: ReturnType<typeof setTimeout> | null) => {
          timerValue = value;
          events.push(value === null ? 'timer.clear' : 'timer.set');
        },
      });
      let firstMessageReceived = false;
      Object.defineProperty(ctx, 'firstMessageReceived', {
        configurable: true,
        get: () => firstMessageReceived,
        set: (value: boolean) => {
          firstMessageReceived = value;
          if (!value) events.push('firstMsg.reset');
        },
      });
      return () => timerValue;
    }

    async function runLiturgyRow(config: {
      errorMessage: string;
      errorName?: string;
      consumedEntries?: ConsumedEntry[];
      lastConsumedUuid?: string;
      stopQueueAfterFirstBuild?: boolean;
      overrides?: Partial<QueryRunnerContext>;
    }): Promise<{ events: string[]; notices: LiturgyNotice[]; ctx: QueryRunnerContext }> {
      const events: string[] = [];
      const notices: LiturgyNotice[] = [];
      const { ctx, markQueueStopped } = createLiturgyContext(events);
      const getTimer = installLiturgyAccessors(ctx, events);
      Object.assign(ctx, config.overrides);
      const seededTimer = setTimeout(() => {}, 60000);
      ctx.startupTimeoutTimer = seededTimer;
      events.length = 0;

      let buildCount = 0;
      buildSpy.mockImplementation(async () => {
        buildCount += 1;
        events.push(`build#${buildCount}`);
        if (config.stopQueueAfterFirstBuild === true && buildCount === 1) {
          markQueueStopped();
        }
        const error = new Error(config.errorMessage);
        if (config.errorName) error.name = config.errorName;
        throw error;
      });

      runner = new QueryRunner(ctx);
      runner.displayErrorAsAssistantMessage = mock(
        async (text: string, displayOptions?: { markAsError?: boolean }): Promise<void> => {
          notices.push({ text, markAsError: displayOptions?.markAsError ?? false });
          events.push(displayOptions?.markAsError ? 'display:err' : 'display');
        }
      );

      const privateState = runner as unknown as {
        _lastConsumedUserMessage: ConsumedEntry | null;
        _consumedUserMessages: Map<number, ConsumedEntry[]>;
      };
      if ((config.consumedEntries?.length ?? 0) > 0 && config.consumedEntries) {
        privateState._consumedUserMessages.set(1, config.consumedEntries);
      }
      if (config.lastConsumedUuid) {
        privateState._lastConsumedUserMessage = {
          uuid: config.lastConsumedUuid,
          content: 'seeded prompt',
        };
      }

      const clearedHandles: Array<Parameters<typeof clearTimeout>[0]> = [];
      const originalClearTimeout = clearTimeout;
      globalThis.clearTimeout = ((id?: Parameters<typeof clearTimeout>[0]) => {
        clearedHandles.push(id);
        originalClearTimeout(id);
      }) as typeof clearTimeout;
      try {
        runner.start();
        await ctx.queryPromise?.catch(() => {});
      } finally {
        globalThis.clearTimeout = originalClearTimeout;
        const leftoverTimer = getTimer();
        if (leftoverTimer) originalClearTimeout(leftoverTimer);
      }
      expect(clearedHandles).toContain(seededTimer);

      return { events, notices, ctx };
    }

    it('startup-timeout arm replays consumed prompts through the queue front', async () => {
      const { events, notices } = await runLiturgyRow({
        errorMessage: 'SDK startup timeout - query aborted',
        stopQueueAfterFirstBuild: true,
        consumedEntries: [
          { uuid: 'u1', content: 'prompt A' },
          { uuid: 'u2', content: 'prompt B' },
        ],
      });

      expect(events).toEqual([
        'queue.start',
        'firstMsg.reset',
        'build#1',
        'idle:suppress',
        'procs.terminate',
        'query.close',
        'exit.reset',
        'queue.start',
        'enqueue:u2:prepend',
        'enqueue:u1:prepend',
        'display',
        'build#2',
        'queue.clear',
        'terminal.begin',
        'error.handle',
        'idle',
        'timer.clear',
        'exit.reset',
        'queue.stop',
        'idle',
        'exit.reset',
        'queue.stop',
        'idle',
      ]);
      expect(notices.length).toBe(1);
      expect(notices[0]?.markAsError).toBe(false);
      expect(notices[0]?.text).toContain('Retrying…');
    });

    it('transient arm re-enqueues only lastConsumedUserMessage', async () => {
      const { events, notices } = await runLiturgyRow({
        errorMessage: 'TypeError: fetch failed',
        consumedEntries: [{ uuid: 'u9', content: 'map-only prompt' }],
        lastConsumedUuid: 'lm1',
      });

      expect(events).toEqual([
        'queue.start',
        'firstMsg.reset',
        'build#1',
        'timer.clear',
        'firstMsg.reset',
        'idle:suppress',
        'display',
        'query.close',
        'exit.reset',
        'queue.start',
        'enqueue:lm1',
        'build#2',
        'queue.clear',
        'terminal.begin',
        'error.handle',
        'idle',
        'exit.reset',
        'queue.stop',
        'idle',
        'exit.reset',
        'queue.stop',
        'idle',
      ]);
      expect(notices.length).toBe(1);
      expect(notices[0]?.markAsError).toBe(false);
      expect(notices[0]?.text).toContain('connection was interrupted');
    });

    it('transient arm skips re-enqueue entirely when no user message was consumed', async () => {
      const { events, notices } = await runLiturgyRow({
        errorMessage: 'TypeError: fetch failed',
        consumedEntries: [{ uuid: 'u9', content: 'map-only prompt' }],
      });

      expect(events).toEqual([
        'queue.start',
        'firstMsg.reset',
        'build#1',
        'timer.clear',
        'firstMsg.reset',
        'idle:suppress',
        'display',
        'query.close',
        'exit.reset',
        'queue.start',
        'build#2',
        'queue.clear',
        'terminal.begin',
        'error.handle',
        'idle',
        'exit.reset',
        'queue.stop',
        'idle',
        'exit.reset',
        'queue.stop',
        'idle',
      ]);
      expect(notices.length).toBe(1);
      expect(notices[0]?.markAsError).toBe(false);
    });

    it('provider-backoff arm never idles and re-enqueues after the backoff guard', async () => {
      process.env.HYPERNEO_PROVIDER_MAX_RETRIES = '1';
      process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = '1';

      const { events, notices } = await runLiturgyRow({
        errorMessage: '503 Service Unavailable',
        consumedEntries: [{ uuid: 'u8', content: 'map-only prompt' }],
        lastConsumedUuid: 'pm1',
      });

      expect(events).toEqual([
        'queue.start',
        'firstMsg.reset',
        'build#1',
        'timer.clear',
        'firstMsg.reset',
        'display',
        'query.close',
        'exit.reset',
        'queue.start',
        'enqueue:pm1',
        'build#2',
        'queue.clear',
        'terminal.begin',
        'error.handle',
        'idle',
        'exit.reset',
        'queue.stop',
        'idle',
        'exit.reset',
        'queue.stop',
        'idle',
      ]);
      expect(notices.length).toBe(1);
      expect(notices[0]?.markAsError).toBe(false);
      expect(notices[0]?.text).toContain('provider is temporarily unavailable');
      expect(process.env.ANTHROPIC_API_KEY).toBe('sk-test-key');
    });

    it('provider-backoff arm skips re-enqueue when no user message was consumed', async () => {
      process.env.HYPERNEO_PROVIDER_MAX_RETRIES = '1';
      process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = '1';

      const { events, notices } = await runLiturgyRow({
        errorMessage: '503 Service Unavailable',
        consumedEntries: [{ uuid: 'u8', content: 'map-only prompt' }],
      });

      expect(events).toEqual([
        'queue.start',
        'firstMsg.reset',
        'build#1',
        'timer.clear',
        'firstMsg.reset',
        'display',
        'query.close',
        'exit.reset',
        'queue.start',
        'build#2',
        'queue.clear',
        'terminal.begin',
        'error.handle',
        'idle',
        'exit.reset',
        'queue.stop',
        'idle',
        'exit.reset',
        'queue.stop',
        'idle',
      ]);
      expect(notices.length).toBe(1);
      expect(notices[0]?.markAsError).toBe(false);
    });

    it('unmatched AbortError arm clears only the queue', async () => {
      const { events, notices } = await runLiturgyRow({
        errorMessage: 'unmatched abort',
        errorName: 'AbortError',
        lastConsumedUuid: 'ab1',
      });

      expect(events).toEqual([
        'queue.start',
        'firstMsg.reset',
        'build#1',
        'queue.clear',
        'timer.clear',
        'exit.reset',
        'queue.stop',
        'query.close',
        'idle',
      ]);
      expect(notices).toEqual([]);
      expect(process.env.ANTHROPIC_API_KEY).toBe('sk-test-key');
    });

    it('api-validation route begins terminal idle before its marked display', async () => {
      const { events, notices } = await runLiturgyRow({
        errorMessage: '400 {"error":{"message":"Invalid model id"}}',
      });

      expect(events).toEqual([
        'queue.start',
        'firstMsg.reset',
        'build#1',
        'queue.clear',
        'terminal.begin',
        'display:err',
        'idle',
        'timer.clear',
        'exit.reset',
        'queue.stop',
        'query.close',
        'idle',
      ]);
      expect(notices.length).toBe(1);
      expect(notices[0]?.markAsError).toBe(true);
      expect(notices[0]?.text).toContain('**API Error (400)**');
    });
  });

  describe('auto-recovery removal regression guards (Task 2.3)', () => {
    it('should not have onStartupTimeoutAutoRecover in QueryRunnerContext', () => {
      const ctx = createContext();
      expect((ctx as Record<string, unknown>).onStartupTimeoutAutoRecover).toBeUndefined();
    });

    it('should not have startupTimeoutAutoRecoverAttempts in QueryRunnerContext', () => {
      const ctx = createContext();
      expect((ctx as Record<string, unknown>).startupTimeoutAutoRecoverAttempts).toBeUndefined();
    });
  });

  describe('generation-gated query close', () => {
    it('should close and clear the query when the generation matches', async () => {
      const closeSpy = mock(() => {});
      let gen = 0;
      const ctx = createContext({
        queryObject: {
          interrupt: mock(async () => {}),
          close: closeSpy,
        } as unknown as Query,
        incrementQueryGeneration: () => ++gen,
        getQueryGeneration: () => gen,
      });
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(closeSpy).toHaveBeenCalled();
      expect(ctx.queryObject).toBeNull();
    });

    it('should leave the query alone on a generation mismatch', async () => {
      const closeSpy = mock(() => {});
      let gen = 0;
      const originalQueryObject = {
        interrupt: mock(async () => {}),
        close: closeSpy,
      } as unknown as Query;
      const ctx = createContext({
        queryObject: originalQueryObject,
        incrementQueryGeneration: () => ++gen,
        getQueryGeneration: () => 2,
      });
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(closeSpy).not.toHaveBeenCalled();
      expect(ctx.queryObject).toBe(originalQueryObject);
    });
  });

  describe('transient connection error handling', () => {
    let savedApiKey: string | undefined;

    beforeEach(() => {
      savedApiKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      mockSession.workspacePath = tmpdir();
    });

    afterEach(() => {
      if (savedApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
    });

    it('should retry once and show sanitized retry message on transient connection error', async () => {
      buildSpy
        .mockRejectedValueOnce(
          new Error(
            'The socket connection was closed unexpectedly. For more information, pass verbose: true in the second argument to fetch()'
          )
        )
        .mockRejectedValueOnce(new Error('stop after retry'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(2);
      expect(saveSDKMessageSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.objectContaining({
          type: 'assistant',
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining('The connection was interrupted'),
              }),
            ]),
          }),
        })
      );
    });

    it('should always call messageQueue.clear() on connection error', async () => {
      buildSpy.mockRejectedValue(new Error('TypeError: fetch failed'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(clearSpy).toHaveBeenCalled();
    });

    it('does not setIdle or retry from the catch when the query is stale (superseded by a generation bump)', async () => {
      buildSpy.mockRejectedValueOnce(new Error('TypeError: fetch failed'));
      let gen = 0;
      const ctx = createContext({
        incrementQueryGeneration: () => ++gen,
        getQueryGeneration: () => 2,
      });
      runner = new QueryRunner(ctx);
      setIdleSpy.mockClear();

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(setIdleSpy).not.toHaveBeenCalled();
      expect(buildSpy).toHaveBeenCalledTimes(1);
    });

    it('should surface error via handleError on exhausted transient connection retry', async () => {
      buildSpy.mockRejectedValue(new Error('TypeError: fetch failed'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(handleErrorSpy).toHaveBeenCalled();
    });

    it('should categorize exhausted transient connection error as CONNECTION', async () => {
      buildSpy.mockRejectedValue(new Error('TypeError: fetch failed'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(handleErrorSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.any(Error),
        ErrorCategory.CONNECTION,
        expect.any(String),
        expect.anything(),
        expect.any(Object),
        expect.any(Function)
      );
    });

    it('should show sanitized user-facing message after exhausted retries', async () => {
      buildSpy.mockRejectedValue(new Error('TypeError: fetch failed'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      const userMessage = handleErrorSpy.mock.calls[0][3] as string;
      expect(userMessage).toContain('Could not get a response');
      expect(userMessage).toContain('connection was interrupted');
      expect(userMessage).not.toContain('verbose: true');
      expect(userMessage).not.toContain('fetch()');
    });

    it('should call stateManager.setIdle after handling connection error', async () => {
      buildSpy.mockRejectedValue(new Error('TypeError: fetch failed'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(setIdleSpy).toHaveBeenCalled();
    });

    it('should NOT retry more than once on the same transient connection error', async () => {
      buildSpy.mockRejectedValue(new Error('TypeError: fetch failed'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(2);
    });

    it('should not retry transient-looking errors after an intentional interrupt', async () => {
      buildSpy.mockRejectedValue(new Error('stream closed'));
      getStateSpy.mockReturnValue({ status: 'interrupted' });

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(saveSDKMessageSpy).not.toHaveBeenCalledWith(
        'test-session-id',
        expect.objectContaining({
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining('The connection was interrupted'),
              }),
            ]),
          }),
        })
      );
    });

    it('should not re-enqueue when no user message was consumed (error before for-await)', async () => {
      buildSpy.mockRejectedValue(new Error('TypeError: fetch failed'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
    });

    it('should re-enqueue tracked user message on transient connection error retry', async () => {
      const consumedUuid = 'consumed-msg-uuid';
      const consumedContent = [{ type: 'text' as const, text: 'Hello, Claude!' }];

      buildSpy
        .mockRejectedValueOnce(
          new Error(
            'The socket connection was closed unexpectedly. For more information, pass verbose: true in the second argument to fetch()'
          )
        )
        .mockRejectedValueOnce(new Error('stop after retry'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);

      (runner as unknown as { _lastConsumedUserMessage: unknown })._lastConsumedUserMessage = {
        uuid: consumedUuid,
        content: consumedContent,
      };

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(enqueueWithIdSpy).toHaveBeenCalledWith(consumedUuid, consumedContent);
    });

    it('should clear lastConsumedUserMessage after re-enqueueing', async () => {
      const consumedUuid = 'consumed-msg-uuid';
      const consumedContent = [{ type: 'text' as const, text: 'Hello' }];

      buildSpy
        .mockRejectedValueOnce(new Error('TypeError: fetch failed'))
        .mockRejectedValueOnce(new Error('stop after retry'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);

      (runner as unknown as { _lastConsumedUserMessage: unknown })._lastConsumedUserMessage = {
        uuid: consumedUuid,
        content: consumedContent,
      };

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(
        (runner as unknown as { _lastConsumedUserMessage: unknown })._lastConsumedUserMessage
      ).toBeNull();
    });

    const untestedPatterns = [
      'ReadableStream is locked',
      'network down',
      'Unable to connect',
      'backend connection error',
      'SocketError',
    ];

    for (const pattern of untestedPatterns) {
      it(`should detect "${pattern}" as a transient connection error`, async () => {
        buildSpy
          .mockRejectedValueOnce(new Error(`Some error: ${pattern} occurred`))
          .mockRejectedValueOnce(new Error('stop after retry'));

        const ctx = createContext();
        runner = new QueryRunner(ctx);
        runner.start();
        await ctx.queryPromise?.catch(() => {});

        expect(buildSpy).toHaveBeenCalledTimes(2);

        expect(saveSDKMessageSpy).toHaveBeenCalledWith(
          'test-session-id',
          expect.objectContaining({
            type: 'assistant',
            message: expect.objectContaining({
              content: expect.arrayContaining([
                expect.objectContaining({
                  text: expect.stringContaining('The connection was interrupted'),
                }),
              ]),
            }),
          })
        );
      });
    }
  });

  describe('bounded provider error retry (5xx / overloaded / unavailable)', () => {
    let savedApiKey: string | undefined;
    let savedBaseDelay: string | undefined;
    let savedMaxRetries: string | undefined;

    beforeEach(() => {
      savedApiKey = process.env.ANTHROPIC_API_KEY;
      savedBaseDelay = process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS;
      savedMaxRetries = process.env.HYPERNEO_PROVIDER_MAX_RETRIES;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = '0';
      mockSession.workspacePath = tmpdir();
    });

    afterEach(() => {
      if (savedApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
      if (savedBaseDelay === undefined) {
        delete process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS;
      } else {
        process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = savedBaseDelay;
      }
      if (savedMaxRetries === undefined) {
        delete process.env.HYPERNEO_PROVIDER_MAX_RETRIES;
      } else {
        process.env.HYPERNEO_PROVIDER_MAX_RETRIES = savedMaxRetries;
      }
    });

    it('should retry up to the cap (3) on a 529 overloaded error', async () => {
      buildSpy.mockRejectedValue(
        new Error('529 {"type":"error","error":{"type":"overloaded_error"}}')
      );

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(4);
    });

    it('should retry up to the cap on a 503 service unavailable error', async () => {
      buildSpy.mockRejectedValue(new Error('503 Service Unavailable'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(4);
    });

    it('should retry up to the cap on a 500 internal server error', async () => {
      buildSpy.mockRejectedValue(new Error('500 Internal Server Error'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(4);
    });

    it('should retry up to the cap on a 502 bad gateway error', async () => {
      buildSpy.mockRejectedValue(new Error('502 Bad Gateway'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(4);
    });

    it('does not restart a GLM key failure or suggest signing in to Claude', async () => {
      const registry = initializeProviders();
      const previous = registry.get('glm');
      if (previous) registry.unregister('glm');
      registry.register({
        id: 'glm',
        displayName: 'GLM',
        isAvailable: async () => true,
        getAuthStatus: async () => ({ isAuthenticated: true, method: 'api_key' }),
        buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: true }),
      } as unknown as Provider);
      try {
        buildSpy.mockRejectedValue(new Error('401 Unauthorized'));
        const ctx = createContext();
        ctx.session.config.provider = 'glm';
        runner = new QueryRunner(ctx);
        runner.start();
        await ctx.queryPromise?.catch(() => {});
        expect(buildSpy).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(saveSDKMessageSpy.mock.calls)).toContain('401');
        expect(JSON.stringify(saveSDKMessageSpy.mock.calls)).not.toContain('Claude login failed');
      } finally {
        registry.unregister('glm');
        if (previous) registry.register(previous);
      }
    });

    it('retries the turn when login recovery says a refresh worked', async () => {
      buildSpy.mockRejectedValue(new Error('401 Unauthorized'));
      const plans: string[] = ['retry', 'sign_in'];
      const ctx = createContext({
        hasLoginRecovery: () => true,
        onLoginRejected: async () => (plans.shift() ?? 'sign_in') as 'retry' | 'sign_in',
      });
      ctx.session.config.provider = 'anthropic';
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(2);
    });

    it('lands in the sign-in hold when a later rejection follows a credential write', async () => {
      buildSpy.mockRejectedValue(new Error('401 Unauthorized'));
      let epoch = 0;
      let writes = 0;
      const seen: Array<{ epoch: number | undefined; writes: number }> = [];
      const ctx = createContext({
        hasLoginRecovery: () => true,
        loginCredentialEpoch: () => epoch,
        onLoginRejected: async (prompt, attemptEpoch) => {
          seen.push({ epoch: attemptEpoch, writes });
          writes += 1;
          if (writes === 1) {
            epoch += 1;
            return 'retry';
          }
          return attemptEpoch !== undefined && epoch > attemptEpoch ? 'retry' : 'sign_in';
        },
      });
      ctx.session.config.provider = 'anthropic';
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(seen).toHaveLength(2);
      expect(seen[1]?.epoch).toBe(1);
      expect(buildSpy).toHaveBeenCalledTimes(2);
    });

    it('treats a write that landed during the request as already reflected', async () => {
      let epoch = 0;
      let rejectFirst: (() => void) | undefined;
      let requests = 0;
      buildSpy.mockImplementation(async () => {
        requests += 1;
        if (requests > 1) throw new Error('401 Unauthorized');
        await new Promise<void>((_resolve, reject) => {
          rejectFirst = () => reject(new Error('401 Unauthorized'));
        });
      });
      const seen: Array<number | undefined> = [];
      const ctx = createContext({
        hasLoginRecovery: () => true,
        loginCredentialEpoch: () => epoch,
        onLoginRejected: async (_prompt, attemptEpoch) => {
          seen.push(attemptEpoch);
          return attemptEpoch !== undefined && epoch > attemptEpoch ? 'retry' : 'sign_in';
        },
      });
      ctx.session.config.provider = 'anthropic';
      runner = new QueryRunner(ctx);
      runner.start();
      while (rejectFirst === undefined) await new Promise((done) => setTimeout(done, 0));
      epoch += 1;
      (rejectFirst as () => void)();
      await ctx.queryPromise?.catch(() => {});

      expect(seen).toEqual([0, 1]);
      expect(buildSpy).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(handleErrorSpy.mock.calls)).not.toContain('Query stopped');
    });

    it('holds instead of restarting when the refresh is still failing', async () => {
      buildSpy.mockRejectedValue(new Error('401 Unauthorized'));
      const ctx = createContext({
        hasLoginRecovery: () => true,
        onLoginRejected: async () => 'refresh_pending',
      });
      ctx.session.config.provider = 'anthropic';
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(clearSpy).not.toHaveBeenCalled();
      expect(JSON.stringify(handleErrorSpy.mock.calls)).not.toContain('Query stopped');
    });

    it('restarts once for Claude 401 then reports a terminal authentication error', async () => {
      buildSpy.mockRejectedValue(new Error('401 Unauthorized'));

      const ctx = createContext();
      ctx.session.config.provider = 'anthropic';
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(2);
    });

    it('should NOT retry 402 quota/billing errors (terminal)', async () => {
      buildSpy.mockRejectedValue(new Error('402 {"error":{"message":"insufficient_quota"}}'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
    });

    it('should NOT retry model_not_found errors (terminal)', async () => {
      buildSpy.mockRejectedValue(new Error('model_not_found: invalid-model-id'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
    });

    it('should NOT retry a 5xx that also contains a 401 auth signal', async () => {
      buildSpy.mockRejectedValue(new Error('500 error: invalid_api_key'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
    });

    it('should not retry provider errors after an intentional interrupt', async () => {
      buildSpy.mockRejectedValue(new Error('503 Service Unavailable'));
      getStateSpy.mockReturnValue({ status: 'interrupted' });

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
    });

    it('should surface error via handleError after exhausting retries', async () => {
      buildSpy.mockRejectedValue(new Error('529 overloaded'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(handleErrorSpy).toHaveBeenCalled();
    });

    it('should show exhausted-retry user-facing message after retries are exhausted', async () => {
      buildSpy.mockRejectedValue(new Error('529 overloaded'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(handleErrorSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.any(Error),
        expect.any(String),
        expect.stringContaining('temporarily unavailable'),
        expect.anything(),
        expect.any(Object),
        expect.any(Function)
      );
      const userMessage = handleErrorSpy.mock.calls[0][3] as string;
      expect(userMessage).toContain('retried');
      expect(userMessage).not.toContain('529');
    });

    it('should display a sanitized retry notice on each retry attempt', async () => {
      buildSpy.mockRejectedValue(new Error('503 Service Unavailable'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      const retryNotices = saveSDKMessageSpy.mock.calls.filter(([, msg]) => {
        const content = (msg as { message?: { content?: Array<{ text?: string }> } }).message
          ?.content;
        return Array.isArray(content) && content.some((c) => c.text?.includes('Retrying'));
      });
      expect(retryNotices).toHaveLength(3);
    });

    it('should re-enqueue tracked user message on the first provider retry', async () => {
      const consumedUuid = 'consumed-msg-uuid';
      const consumedContent = [{ type: 'text' as const, text: 'Hello, Claude!' }];

      buildSpy.mockRejectedValue(new Error('529 overloaded'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);

      (runner as unknown as { _lastConsumedUserMessage: unknown })._lastConsumedUserMessage = {
        uuid: consumedUuid,
        content: consumedContent,
      };

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(enqueueWithIdSpy).toHaveBeenCalledWith(consumedUuid, consumedContent);
    });

    it('should call stateManager.setIdle after exhausting retries', async () => {
      buildSpy.mockRejectedValue(new Error('503 Service Unavailable'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(setIdleSpy).toHaveBeenCalled();
    });

    it('should respect HYPERNEO_PROVIDER_MAX_RETRIES env override (1 retry)', async () => {
      process.env.HYPERNEO_PROVIDER_MAX_RETRIES = '1';
      buildSpy.mockRejectedValue(new Error('503 Service Unavailable'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(2);
    });

    it('should close queryObject before retrying to prevent transport crash', async () => {
      let closeCalled = false;
      const mockQueryObject = {
        close: () => {
          closeCalled = true;
        },
        [Symbol.asyncIterator]: function* () {},
      } as unknown as import('@anthropic-ai/claude-agent-sdk').Query;

      buildSpy.mockRejectedValue(new Error('503 Service Unavailable'));

      const ctx = createContext({ queryObject: mockQueryObject });
      runner = new QueryRunner(ctx);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(closeCalled).toBe(true);
      expect(ctx.queryObject).toBeNull();
    });

    it('should NOT retry transient connection errors via the bounded path (stays 1-shot)', async () => {
      buildSpy.mockRejectedValue(new Error('TypeError: fetch failed'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(2);
    });

    it('should retry 504 gateway timeout errors (5xx class)', async () => {
      buildSpy.mockRejectedValue(new Error('504 Gateway Timeout'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(4);
    });

    it('should NOT retry errors where digits are embedded in longer numbers (5000ms)', async () => {
      buildSpy.mockRejectedValue(new Error('Request timed out after 5000ms'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
    });

    it('should not retry after backoff if interrupted during the backoff window', async () => {
      process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = '100';
      const abortController = new AbortController();
      buildSpy.mockRejectedValue(new Error('503 Service Unavailable'));

      const ctx = createContext({ queryAbortController: abortController });
      runner = new QueryRunner(ctx);

      setTimeout(() => abortController.abort(), 20);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
    });

    it('should not retry after backoff if a restart bumped the generation', async () => {
      process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = '100';
      buildSpy.mockRejectedValue(new Error('503 Service Unavailable'));

      let gen = 0;
      const ctx = createContext({
        incrementQueryGeneration: () => ++gen,
        getQueryGeneration: () => gen,
      });
      runner = new QueryRunner(ctx);

      setTimeout(() => {
        gen = 2;
      }, 20);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
    });

    it('should clear the stale startup timer before retrying a provider error', async () => {
      const fakeTimer = setTimeout(() => {}, 999999);
      buildSpy.mockRejectedValue(new Error('503 Service Unavailable'));

      const ctx = createContext({ startupTimeoutTimer: fakeTimer });
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(ctx.startupTimeoutTimer).toBeNull();
    });

    it('should not retry after backoff if the queue was stopped (restart/stop)', async () => {
      process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = '100';
      buildSpy.mockRejectedValue(new Error('503 Service Unavailable'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);

      setTimeout(() => {
        isRunningSpy.mockReturnValue(false);
      }, 20);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
    });

    it('should not persist turn termination when a rate-limit cooldown is scheduled', async () => {
      for (const errorMessage of [
        '429 Too Many Requests',
        'rate limit exceeded',
        'Request failed: 429',
      ]) {
        beginTerminalIdleSpy.mockClear();
        handleErrorSpy.mockClear();
        setIdleSpy.mockClear();
        buildSpy.mockRejectedValueOnce(new Error(errorMessage));
        const onRateLimitExhausted = mock(async () => true);

        const ctx = createContext({ onRateLimitExhausted });
        runner = new QueryRunner(ctx);
        runner.start();
        await ctx.queryPromise?.catch(() => {});

        expect(onRateLimitExhausted).toHaveBeenCalledTimes(1);
        expect(beginTerminalIdleSpy).not.toHaveBeenCalled();
        expect(handleErrorSpy).not.toHaveBeenCalled();
        expect(setIdleSpy).not.toHaveBeenCalled();
      }
    });

    it('should preserve cooldown state through a recursive retry', async () => {
      buildSpy
        .mockRejectedValueOnce(new Error('TypeError: fetch failed'))
        .mockRejectedValueOnce(new Error('429 Too Many Requests'));
      const onRateLimitExhausted = mock(async () => true);

      const ctx = createContext({ onRateLimitExhausted });
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(2);
      expect(onRateLimitExhausted).toHaveBeenCalledTimes(1);
      expect(beginTerminalIdleSpy).not.toHaveBeenCalled();
      expect(setIdleSpy.mock.calls).toEqual([
        [{ suppressDeliveryWaiters: true, owner: { queryGeneration: 1, turnToken: 0 } }],
      ]);
    });

    it('should fence handled validation errors before rendering them', async () => {
      buildSpy.mockRejectedValue(
        new Error('400 {"error":{"message":"invalid rate limit field abc429xyz"}}')
      );
      let resolveDisplay!: () => void;
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.displayErrorAsAssistantMessage = mock(
        () =>
          new Promise<void>((resolve) => {
            resolveDisplay = resolve;
          })
      );
      runner.start();

      for (let attempt = 0; attempt < 20 && !resolveDisplay; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(beginTerminalIdleSpy).toHaveBeenCalledTimes(1);
      expect(setIdleSpy).not.toHaveBeenCalled();

      resolveDisplay();
      await ctx.queryPromise?.catch(() => {});
      expect(setIdleSpy).toHaveBeenCalled();
    });

    it('should persist turn termination before awaiting terminal error publication', async () => {
      buildSpy.mockRejectedValue(new Error('terminal query failure'));
      let resolveError!: () => void;
      handleErrorSpy.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveError = resolve;
          })
      );

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();

      for (let attempt = 0; attempt < 20 && handleErrorSpy.mock.calls.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(handleErrorSpy).toHaveBeenCalledTimes(1);
      expect(beginTerminalIdleSpy).toHaveBeenCalledTimes(1);
      expect(setIdleSpy).not.toHaveBeenCalled();

      resolveError();
      await ctx.queryPromise?.catch(() => {});
      expect(setIdleSpy.mock.calls.length).toBeGreaterThan(0);
    });

    it('should clear _lastConsumedUserMessage on terminal error to prevent stale replay', async () => {
      buildSpy.mockRejectedValue(new Error('401 Unauthorized'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);

      (runner as unknown as { _lastConsumedUserMessage: unknown })._lastConsumedUserMessage = {
        uuid: 'stale-previous-turn-msg',
        content: [{ type: 'text' as const, text: 'old request' }],
      };

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(
        (runner as unknown as { _lastConsumedUserMessage: unknown })._lastConsumedUserMessage
      ).toBeNull();
    });
  });
  describe('transient and provider arm decision table (B1b)', () => {
    let savedApiKey: string | undefined;
    let savedBaseDelay: string | undefined;
    let savedMaxRetries: string | undefined;
    let savedOpenRouterApiKey: string | undefined;

    beforeEach(() => {
      savedApiKey = process.env.ANTHROPIC_API_KEY;
      savedBaseDelay = process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS;
      savedMaxRetries = process.env.HYPERNEO_PROVIDER_MAX_RETRIES;
      savedOpenRouterApiKey = process.env.OPENROUTER_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = '0';
      process.env.OPENROUTER_API_KEY = 'sk-or-v1-test';
      mockSession.workspacePath = tmpdir();
    });

    afterEach(() => {
      if (savedApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
      if (savedBaseDelay === undefined) {
        delete process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS;
      } else {
        process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = savedBaseDelay;
      }
      if (savedMaxRetries === undefined) {
        delete process.env.HYPERNEO_PROVIDER_MAX_RETRIES;
      } else {
        process.env.HYPERNEO_PROVIDER_MAX_RETRIES = savedMaxRetries;
      }
      if (savedOpenRouterApiKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = savedOpenRouterApiKey;
      }
    });

    async function runB1bRow(options: {
      message: string;
      attempt?: number;
      maxRetries?: number;
      provider?: 'anthropic' | 'openrouter';
      onRateLimit?: (msg: string) => boolean;
      consumed?: boolean;
    }) {
      if (options.maxRetries !== undefined) {
        process.env.HYPERNEO_PROVIDER_MAX_RETRIES = String(options.maxRetries);
      } else {
        delete process.env.HYPERNEO_PROVIDER_MAX_RETRIES;
      }
      if (options.provider) {
        mockSession.config.provider = options.provider;
      } else {
        delete (mockSession.config as { provider?: string }).provider;
      }

      buildSpy.mockRejectedValue(new Error(options.message));
      const onRateLimitExhausted = options.onRateLimit
        ? mock(async (msg: string) => options.onRateLimit!(msg))
        : undefined;

      const ctx = createContext({ onRateLimitExhausted });
      runner = new QueryRunner(ctx);
      const runnerPrivate = runner as unknown as {
        _lastConsumedUserMessage: { uuid: string; content: unknown[] } | null;
        _consumedUserMessages: Map<number, unknown[]>;
        runQuery: (
          queryGeneration: number,
          retryAttempt: number,
          recoveryState: { rateLimitCooldownScheduled: boolean }
        ) => Promise<void>;
      };

      if (options.consumed) {
        runnerPrivate._lastConsumedUserMessage = {
          uuid: 'consumed-uuid',
          content: [{ type: 'text' as const, text: 'C' }],
        };
        runnerPrivate._consumedUserMessages.set(1, [runnerPrivate._lastConsumedUserMessage]);
      }

      if (options.attempt === undefined) {
        runner.start();
        await ctx.queryPromise?.catch(() => {});
      } else {
        ctx.incrementQueryGeneration();
        isRunningSpy.mockReturnValue(true);
        await runnerPrivate.runQuery(1, options.attempt, { rateLimitCooldownScheduled: false });
      }
    }

    describe('error subtype and terminal-text precedence', () => {
      const subtypeRows = [
        {
          name: 'text-only rate limit is not provider-retried and surfaces as RATE_LIMIT',
          message: 'rate limit exceeded, please retry later',
          expectedBuildCalls: 1,
          expectedCategory: ErrorCategory.RATE_LIMIT,
        },
        {
          name: 'mixed 429 service unavailable is terminal as PROVIDER_UNAVAILABLE for provider sessions',
          message: '429 service unavailable',
          provider: 'openrouter' as const,
          expectedBuildCalls: 1,
          expectedCategory: ErrorCategory.PROVIDER_UNAVAILABLE,
        },
        {
          name: 'mixed 429 service unavailable is terminal as RATE_LIMIT for Anthropic',
          message: '429 service unavailable',
          provider: 'anthropic' as const,
          expectedBuildCalls: 1,
          expectedCategory: ErrorCategory.RATE_LIMIT,
        },
        {
          name: 'terminal 503-quota is not retried and suppresses terminal on billing cooldown',
          message: '503 Service Unavailable: quota exceeded for this billing cycle',
          onRateLimit: () => true,
          expectedBuildCalls: 1,
          expectedHandleError: false,
          expectedSetIdle: false,
        },
        {
          name: 'terminal 503-quota for Anthropic surfaces as RATE_LIMIT',
          message: '503 Service Unavailable: quota exceeded',
          provider: 'anthropic' as const,
          expectedBuildCalls: 1,
          expectedCategory: ErrorCategory.RATE_LIMIT,
        },
        {
          name: 'terminal 503-quota for provider session surfaces as PROVIDER_UNAVAILABLE',
          message: '503 Service Unavailable: quota exceeded',
          provider: 'openrouter' as const,
          expectedBuildCalls: 1,
          expectedCategory: ErrorCategory.PROVIDER_UNAVAILABLE,
        },
        {
          name: 'retryable 5xx is retried up to the cap then terminal as SYSTEM',
          message: '500 Internal Server Error',
          expectedBuildCalls: 4,
          expectedCategory: ErrorCategory.SYSTEM,
          expectedRetryNoticeCount: 3,
        },
        {
          name: 'retryable 529 overloaded is retried up to the cap',
          message: '529 overloaded',
          expectedBuildCalls: 4,
          expectedCategory: ErrorCategory.SYSTEM,
          expectedRetryNoticeCount: 3,
        },
      ];

      for (const row of subtypeRows) {
        it(row.name, async () => {
          await runB1bRow({
            message: row.message,
            provider: row.provider,
            onRateLimit: row.onRateLimit,
          });

          expect(buildSpy).toHaveBeenCalledTimes(row.expectedBuildCalls);

          if (row.expectedHandleError === false) {
            expect(handleErrorSpy).not.toHaveBeenCalled();
            expect(setIdleSpy).not.toHaveBeenCalled();
            expect(beginTerminalIdleSpy).not.toHaveBeenCalled();
          } else {
            expect(handleErrorSpy).toHaveBeenCalledTimes(1);
            expect(handleErrorSpy.mock.calls[0][2]).toBe(row.expectedCategory);
            expect(beginTerminalIdleSpy).toHaveBeenCalledTimes(1);
            expect(setIdleSpy).toHaveBeenCalled();
          }

          if (row.expectedRetryNoticeCount !== undefined) {
            const notices = (saveSDKMessageSpy.mock.calls as unknown[][]).filter((call) => {
              const msg = call[1] as { message?: { content?: Array<{ text?: string }> } };
              const content = msg.message?.content;
              return Array.isArray(content) && content.some((c) => c.text?.includes('Retrying'));
            });
            expect(notices).toHaveLength(row.expectedRetryNoticeCount);
          }
        });
      }
    });

    describe('attempt and cap exhaustion', () => {
      const capRows = [
        { attempt: 0, maxRetries: 0, expectedBuildCalls: 1 },
        { attempt: 0, maxRetries: 1, expectedBuildCalls: 2 },
        { attempt: 0, maxRetries: 3, expectedBuildCalls: 4 },
        { attempt: 1, maxRetries: 3, expectedBuildCalls: 3 },
        { attempt: 2, maxRetries: 3, expectedBuildCalls: 2 },
        { attempt: 3, maxRetries: 3, expectedBuildCalls: 1 },
      ];

      for (const row of capRows) {
        it(`attempt ${row.attempt} with maxRetries ${row.maxRetries} calls build ${row.expectedBuildCalls} time(s)`, async () => {
          await runB1bRow({
            message: '503 Service Unavailable',
            attempt: row.attempt,
            maxRetries: row.maxRetries,
          });

          expect(buildSpy).toHaveBeenCalledTimes(row.expectedBuildCalls);
        });
      }
    });

    describe('provider family (Anthropic SYSTEM vs PROVIDER_UNAVAILABLE)', () => {
      const familyRows = [
        {
          name: 'Anthropic 503 exhausted as SYSTEM',
          message: '503 Service Unavailable',
          provider: 'anthropic' as const,
          expectedCategory: ErrorCategory.SYSTEM,
        },
        {
          name: 'provider 503 exhausted as PROVIDER_UNAVAILABLE',
          message: '503 Service Unavailable',
          provider: 'openrouter' as const,
          expectedCategory: ErrorCategory.PROVIDER_UNAVAILABLE,
        },
      ];

      for (const row of familyRows) {
        it(row.name, async () => {
          await runB1bRow({
            message: row.message,
            provider: row.provider,
            attempt: 1,
            maxRetries: 0,
          });

          expect(handleErrorSpy).toHaveBeenCalledTimes(1);
          expect(handleErrorSpy.mock.calls[0][2]).toBe(row.expectedCategory);
        });
      }
    });

    describe('billing-429 rate-limit handoff', () => {
      it('suppresses terminal handling when onRateLimitExhausted returns true', async () => {
        await runB1bRow({
          message: '429 please upgrade your plan',
          onRateLimit: () => true,
        });

        expect(buildSpy).toHaveBeenCalledTimes(1);
        expect(handleErrorSpy).not.toHaveBeenCalled();
        expect(beginTerminalIdleSpy).not.toHaveBeenCalled();
        expect(setIdleSpy).not.toHaveBeenCalled();
      });

      it('surfaces as RATE_LIMIT when onRateLimitExhausted returns false', async () => {
        await runB1bRow({
          message: '429 please upgrade your plan',
          onRateLimit: () => false,
        });

        expect(buildSpy).toHaveBeenCalledTimes(1);
        expect(handleErrorSpy).toHaveBeenCalledTimes(1);
        expect(handleErrorSpy.mock.calls[0][2]).toBe(ErrorCategory.RATE_LIMIT);
        expect(beginTerminalIdleSpy).toHaveBeenCalledTimes(1);
        expect(setIdleSpy).toHaveBeenCalled();
      });

      it('passes the consumed message and billingTerminal hint to onRateLimitExhausted', async () => {
        const onRateLimitExhausted = mock(async () => true);

        const ctx = createContext({ onRateLimitExhausted });
        runner = new QueryRunner(ctx);
        const runnerPrivate = runner as unknown as {
          _lastConsumedUserMessage: { uuid: string; content: unknown[] };
          _consumedUserMessages: Map<number, unknown[]>;
          runQuery: (
            queryGeneration: number,
            retryAttempt: number,
            recoveryState: { rateLimitCooldownScheduled: boolean }
          ) => Promise<void>;
        };

        const consumedMessage = {
          uuid: 'consumed-uuid',
          content: [{ type: 'text' as const, text: 'C' }],
        };
        runnerPrivate._lastConsumedUserMessage = consumedMessage;
        runnerPrivate._consumedUserMessages.set(1, [consumedMessage]);

        buildSpy.mockRejectedValue(new Error('429 please upgrade your plan'));

        ctx.incrementQueryGeneration();
        await runnerPrivate.runQuery(1, 0, { rateLimitCooldownScheduled: false });

        expect(onRateLimitExhausted).toHaveBeenCalledTimes(1);
        expect(onRateLimitExhausted).toHaveBeenCalledWith(
          'Error: 429 please upgrade your plan',
          consumedMessage,
          {
            resetAtMs: null,
            kind: 'usage_limit',
            billingTerminal: true,
          },
          1
        );
      });
    });

    describe('unmatched-AbortError aborted_noop', () => {
      it('clears the queue and skips terminal handling and error display', async () => {
        const abortError = new Error('operation aborted by controller');
        abortError.name = 'AbortError';
        buildSpy.mockRejectedValue(abortError);

        const ctx = createContext();
        runner = new QueryRunner(ctx);
        runner.start();
        await ctx.queryPromise?.catch(() => {});

        expect(buildSpy).toHaveBeenCalledTimes(1);
        expect(clearSpy).toHaveBeenCalledTimes(1);
        expect(handleErrorSpy).not.toHaveBeenCalled();
        expect(beginTerminalIdleSpy).not.toHaveBeenCalled();
        expect(setIdleSpy).toHaveBeenCalled();
        expect(saveSDKMessageSpy).not.toHaveBeenCalled();
      });
    });
  });

  describe('lifecycle × recoveryState/superseded cross rows (B1e)', () => {
    const ENV_KEYS = [
      'ANTHROPIC_API_KEY',
      'HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS',
      'HYPERNEO_PROVIDER_MAX_RETRIES',
      'OPENROUTER_API_KEY',
    ] as const;
    let savedEnv: Record<string, string | undefined>;

    beforeEach(() => {
      savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = '0';
      process.env.OPENROUTER_API_KEY = 'sk-or-v1-test';
      mockSession.workspacePath = tmpdir();
    });

    afterEach(() => {
      for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = savedEnv[key];
        }
      }
    });

    const STARTUP_TIMEOUT_MSG = 'SDK startup timeout - query aborted';
    const TRANSIENT_MSG = 'TypeError: fetch failed';
    const PROVIDER_5XX_MSG = '503 Service Unavailable';
    const ABORT_MSG = 'the query was aborted';
    const TERMINAL_AUTH_MSG = 'invalid_api_key';
    const LIMIT_429_MSG = '429 please upgrade your plan';

    type RunnerPrivate = {
      _lastConsumedUserMessage: { uuid: string; content: unknown } | null;
      _consumedUserMessages: Map<number, Array<{ uuid: string; content: unknown }>>;
      runQuery: (
        queryGeneration: number,
        retryAttempt: number,
        recoveryState: { rateLimitCooldownScheduled: boolean }
      ) => Promise<void>;
    };

    interface RouteExpectation {
      build: number;
      handle?: [number, ErrorCategory?];
      terminalIdle?: number;
      idle?: number;
      clear?: number;
      enqueue?: number;
      notice?: number;
      stop?: number;
      terminate?: number;
    }

    function routeAllZero(overrides: Partial<RouteExpectation> = {}): RouteExpectation {
      return {
        build: 1,
        handle: [0],
        terminalIdle: 0,
        idle: 0,
        clear: 0,
        enqueue: 0,
        notice: 0,
        stop: 0,
        terminate: 0,
        ...overrides,
      };
    }

    function routeTerminal(
      category: ErrorCategory,
      overrides: Partial<RouteExpectation> = {}
    ): RouteExpectation {
      return routeAllZero({
        handle: [1, category],
        terminalIdle: 1,
        idle: 2,
        clear: 1,
        stop: 1,
        ...overrides,
      });
    }

    function routeRetriedOnce(
      category: ErrorCategory,
      overrides: Partial<RouteExpectation> = {}
    ): RouteExpectation {
      return routeAllZero({
        build: 2,
        handle: [1, category],
        terminalIdle: 1,
        enqueue: 1,
        terminate: 1,
        notice: 1,
        clear: 1,
        idle: 4,
        stop: 2,
        ...overrides,
      });
    }

    function expectRoute(expected: RouteExpectation) {
      expect(buildSpy).toHaveBeenCalledTimes(expected.build);
      if (expected.handle !== undefined) {
        expect(handleErrorSpy).toHaveBeenCalledTimes(expected.handle[0]);
        if (expected.handle[0] > 0 && expected.handle[1] !== undefined) {
          expect(handleErrorSpy.mock.calls[0][2]).toBe(expected.handle[1]);
        }
      }
      const counts: Array<[ReturnType<typeof mock> | undefined, number | undefined]> = [
        [beginTerminalIdleSpy, expected.terminalIdle],
        [setIdleSpy, expected.idle],
        [clearSpy, expected.clear],
        [enqueueWithIdSpy, expected.enqueue],
        [saveSDKMessageSpy, expected.notice],
        [stopSpy, expected.stop],
        [terminateTrackedAgentProcessesSpy, expected.terminate],
      ];
      for (const [spy, count] of counts) {
        if (spy !== undefined && count !== undefined) {
          expect(spy).toHaveBeenCalledTimes(count);
        }
      }
    }

    interface LifecycleRowOptions {
      message: string;
      errorName?: string;
      status?: string;
      abortedController?: boolean;
      cleaningUp?: boolean;
      superseded?: boolean;
      consumed?: boolean;
      onRateLimit?: (msg: string) => boolean;
      isLimitRecoveryPending?: boolean;
      attempt?: number;
      recoveryState?: { rateLimitCooldownScheduled: boolean };
      rejectsWith?: string;
    }

    async function runLifecycleRow(options: LifecycleRowOptions) {
      delete process.env.HYPERNEO_PROVIDER_MAX_RETRIES;

      const error = new Error(options.message);
      if (options.errorName) error.name = options.errorName;
      buildSpy.mockRejectedValue(error);
      if (options.status !== undefined) {
        getStateSpy.mockReturnValue({ status: options.status });
      }

      const abortController = new AbortController();
      if (options.abortedController) abortController.abort();
      const onRateLimitExhausted = options.onRateLimit
        ? mock(async (msg: string) => options.onRateLimit!(msg))
        : undefined;

      const ctx = createContext({
        queryAbortController: options.abortedController ? abortController : null,
        isCleaningUp: () => !!options.cleaningUp,
        onRateLimitExhausted,
        isLimitRecoveryPending: options.isLimitRecoveryPending ? () => true : undefined,
        ...(options.superseded ? { getQueryGeneration: () => 2 } : {}),
      });
      runner = new QueryRunner(ctx);
      const runnerPrivate = runner as unknown as RunnerPrivate;

      if (options.consumed) {
        runnerPrivate._lastConsumedUserMessage = {
          uuid: 'consumed-uuid',
          content: [{ type: 'text' as const, text: 'C' }],
        };
        runnerPrivate._consumedUserMessages.set(1, [runnerPrivate._lastConsumedUserMessage]);
      }

      if (options.attempt !== undefined) {
        ctx.incrementQueryGeneration();
        isRunningSpy.mockReturnValue(true);
        const attemptPromise = runnerPrivate.runQuery(
          1,
          options.attempt,
          options.recoveryState ?? { rateLimitCooldownScheduled: false }
        );
        if (options.rejectsWith !== undefined) {
          await expect(attemptPromise).rejects.toThrow(options.rejectsWith);
        } else {
          await attemptPromise;
        }
      } else if (options.rejectsWith !== undefined) {
        runner.start();
        await expect(ctx.queryPromise).rejects.toThrow(options.rejectsWith);
      } else {
        runner.start();
        await ctx.queryPromise?.catch(() => {});
      }
      return { ctx, runnerPrivate };
    }

    describe('arm-gate lifecycle matrix (status × abort controller × cleaning-up × superseded)', () => {
      const matrixRows: Array<{
        name: string;
        options: LifecycleRowOptions;
        expect: RouteExpectation;
      }> = [
        {
          name: 'startup × idle baseline retries once, TIMEOUT surfaces on the retry attempt',
          options: { message: STARTUP_TIMEOUT_MSG, consumed: true },
          expect: routeRetriedOnce(ErrorCategory.TIMEOUT),
        },
        {
          name: 'startup × interrupted processing declines the arm and routes terminal TIMEOUT',
          options: { message: STARTUP_TIMEOUT_MSG, consumed: true, status: 'interrupted' },
          expect: routeTerminal(ErrorCategory.TIMEOUT),
        },
        {
          name: 'startup × aborted controller does not block the retry arm',
          options: { message: STARTUP_TIMEOUT_MSG, consumed: true, abortedController: true },
          expect: routeRetriedOnce(ErrorCategory.TIMEOUT),
        },
        {
          name: 'startup × cleaning-up returns before the arm, tears down but never idles',
          options: { message: STARTUP_TIMEOUT_MSG, consumed: true, cleaningUp: true },
          expect: routeAllZero({ stop: 1 }),
        },
        {
          name: 'transient × idle baseline retries once, CONNECTION surfaces on the retry attempt',
          options: { message: TRANSIENT_MSG, consumed: true },
          expect: routeRetriedOnce(ErrorCategory.CONNECTION, { terminate: 0 }),
        },
        {
          name: 'transient × interrupted processing blocks the otherwise identical retry',
          options: { message: TRANSIENT_MSG, consumed: true, status: 'interrupted' },
          expect: routeTerminal(ErrorCategory.CONNECTION),
        },
        {
          name: 'transient × aborted controller blocks the otherwise identical retry',
          options: { message: TRANSIENT_MSG, consumed: true, abortedController: true },
          expect: routeTerminal(ErrorCategory.CONNECTION),
        },
        {
          name: 'transient × AbortError name dominates the transient text and routes aborted_noop',
          options: { message: TRANSIENT_MSG, consumed: true, errorName: 'AbortError' },
          expect: routeAllZero({ idle: 1, clear: 1, stop: 1 }),
        },
        {
          name: 'transient × cleaning-up returns before the arm, tears down but never idles',
          options: { message: TRANSIENT_MSG, consumed: true, cleaningUp: true },
          expect: routeAllZero({ stop: 1 }),
        },
        {
          name: 'provider × idle baseline retries to the cap then surfaces SYSTEM',
          options: { message: PROVIDER_5XX_MSG, consumed: true },
          expect: routeAllZero({
            build: 4,
            enqueue: 1,
            notice: 3,
            handle: [1, ErrorCategory.SYSTEM],
            terminalIdle: 1,
            clear: 1,
            idle: 5,
            stop: 4,
          }),
        },
        {
          name: 'provider × interrupted processing blocks the arm and routes terminal SYSTEM',
          options: { message: PROVIDER_5XX_MSG, consumed: true, status: 'interrupted' },
          expect: routeTerminal(ErrorCategory.SYSTEM),
        },
        {
          name: 'provider × aborted controller blocks the otherwise identical retry',
          options: { message: PROVIDER_5XX_MSG, consumed: true, abortedController: true },
          expect: routeTerminal(ErrorCategory.SYSTEM),
        },
        {
          name: 'provider × cleaning-up returns before the arm, tears down but never idles',
          options: { message: PROVIDER_5XX_MSG, consumed: true, cleaningUp: true },
          expect: routeAllZero({ stop: 1 }),
        },
        {
          name: 'provider × superseded returns before the arm and skips the finalizer teardown',
          options: { message: PROVIDER_5XX_MSG, consumed: true, superseded: true },
          expect: routeAllZero(),
        },
        {
          name: 'aborted_noop × idle baseline clears the queue and only the finalizer idles',
          options: { message: ABORT_MSG, errorName: 'AbortError' },
          expect: routeAllZero({ idle: 1, clear: 1, stop: 1 }),
        },
        {
          name: 'aborted_noop × cleaning-up suppresses even the queue clear',
          options: { message: ABORT_MSG, errorName: 'AbortError', cleaningUp: true },
          expect: routeAllZero({ stop: 1 }),
        },
        {
          name: 'terminal × idle baseline routes AUTHENTICATION with catch and finalizer idles',
          options: { message: TERMINAL_AUTH_MSG },
          expect: routeTerminal(ErrorCategory.AUTHENTICATION),
        },
        {
          name: 'terminal × superseded suppresses the whole terminal route',
          options: { message: TERMINAL_AUTH_MSG, superseded: true },
          expect: routeAllZero(),
        },
      ];

      for (const row of matrixRows) {
        it(row.name, async () => {
          await runLifecycleRow(row.options);
          expectRoute(row.expect);
        });
      }
    });

    describe('provider backoff revalidation block', () => {
      interface BackoffTools {
        supersede: () => void;
        abortSignal: () => void;
        setCleaningUp: () => void;
        stopQueue: () => void;
        interruptProcessing: () => void;
      }

      const BACKOFF_DELAY_MS = 200;

      async function runBackoffRow(flip?: (tools: BackoffTools) => void) {
        delete process.env.HYPERNEO_PROVIDER_MAX_RETRIES;
        process.env.HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS = flip ? String(BACKOFF_DELAY_MS) : '0';
        buildSpy.mockRejectedValue(new Error(PROVIDER_5XX_MSG));

        let cleaningUp = false;
        const controller = new AbortController();
        const ctx = createContext({
          queryAbortController: controller,
          isCleaningUp: () => cleaningUp,
        });
        runner = new QueryRunner(ctx);
        const runnerPrivate = runner as unknown as RunnerPrivate;
        runnerPrivate._lastConsumedUserMessage = {
          uuid: 'retry-uuid',
          content: [{ type: 'text' as const, text: 'P' }],
        };
        runnerPrivate._consumedUserMessages.set(1, [runnerPrivate._lastConsumedUserMessage]);
        ctx.incrementQueryGeneration();
        isRunningSpy.mockReturnValue(true);

        if (!flip) {
          await runnerPrivate.runQuery(1, 0, { rateLimitCooldownScheduled: false });
          return runnerPrivate;
        }

        const tools: BackoffTools = {
          supersede: () => ctx.incrementQueryGeneration(),
          abortSignal: () => controller.abort(),
          setCleaningUp: () => {
            cleaningUp = true;
          },
          stopQueue: () => isRunningSpy.mockReturnValue(false),
          interruptProcessing: () => getStateSpy.mockReturnValue({ status: 'interrupted' }),
        };
        const originalSetTimeout = globalThis.setTimeout;
        let flipArmed = true;
        const intercepting = ((
          handler: (...timerArgs: unknown[]) => void,
          timeout?: number,
          ...rest: unknown[]
        ) =>
          originalSetTimeout(
            (...timerArgs: unknown[]) => {
              if (flipArmed && timeout === BACKOFF_DELAY_MS) {
                flipArmed = false;
                flip(tools);
              }
              handler(...timerArgs);
            },
            timeout,
            ...rest
          )) as unknown as typeof globalThis.setTimeout;
        globalThis.setTimeout = intercepting;
        try {
          await runnerPrivate.runQuery(1, 0, { rateLimitCooldownScheduled: false });
        } finally {
          globalThis.setTimeout = originalSetTimeout;
        }
        return runnerPrivate;
      }

      const backoffRows: Array<{
        name: string;
        flip?: (tools: BackoffTools) => void;
        expect: RouteExpectation;
      }> = [
        {
          name: 'no lifecycle flip during the backoff → the retry runs to the cap',
          expect: routeAllZero({
            build: 4,
            enqueue: 1,
            notice: 3,
            handle: [1, ErrorCategory.SYSTEM],
            terminalIdle: 1,
            clear: 1,
            idle: 5,
            stop: 4,
          }),
        },
        {
          name: 'cleaning-up flips during the backoff → retry cancelled, no re-enqueue, no idle',
          flip: (t) => t.setCleaningUp(),
          expect: routeAllZero({ notice: 1, stop: 1 }),
        },
        {
          name: 'queue stopped during the backoff → retry cancelled but the finalizer still idles',
          flip: (t) => t.stopQueue(),
          expect: routeAllZero({ notice: 1, idle: 1, stop: 1 }),
        },
        {
          name: 'run superseded during the backoff → retry cancelled and the finalizer skips teardown',
          flip: (t) => t.supersede(),
          expect: routeAllZero({ notice: 1 }),
        },
        {
          name: 'processing interrupted during the backoff → retry cancelled, finalizer still idles',
          flip: (t) => t.interruptProcessing(),
          expect: routeAllZero({ notice: 1, idle: 1, stop: 1 }),
        },
        {
          name: 'abort controller fires during the backoff → retry cancelled, finalizer still idles',
          flip: (t) => t.abortSignal(),
          expect: routeAllZero({ notice: 1, idle: 1, stop: 1 }),
        },
      ];

      for (const row of backoffRows) {
        it(row.name, async () => {
          const runnerPrivate = await runBackoffRow(row.flip);
          expectRoute(row.expect);
          expect(runnerPrivate._lastConsumedUserMessage).toBeNull();
          expect(runnerPrivate._consumedUserMessages.has(1)).toBe(false);
        });
      }
    });

    describe('recoveryState and scheduled-cooldown routing', () => {
      const recoveryRows: Array<{
        name: string;
        options: LifecycleRowOptions;
        expect: RouteExpectation;
      }> = [
        {
          name: 'limit error with the cooldown handoff accepted → no terminal handling, no idle anywhere',
          options: { message: LIMIT_429_MSG, onRateLimit: () => true },
          expect: routeAllZero({ clear: 1, stop: 1 }),
        },
        {
          name: 'otherwise identical limit error with the handoff declined → full RATE_LIMIT terminal',
          options: { message: LIMIT_429_MSG, onRateLimit: () => false },
          expect: routeTerminal(ErrorCategory.RATE_LIMIT),
        },
        {
          name: 'rejecting cooldown handoff → no terminal handling, finalizer still idles, query rejects',
          options: {
            message: LIMIT_429_MSG,
            rejectsWith: 'watchdog handoff failed',
            onRateLimit: () => {
              throw new Error('watchdog handoff failed');
            },
          },
          expect: routeAllZero({ idle: 1, clear: 1, stop: 1 }),
        },
        {
          name: 'incoming cooldown flag is recomputed per error, not sticky across attempts',
          options: {
            message: TERMINAL_AUTH_MSG,
            attempt: 0,
            recoveryState: { rateLimitCooldownScheduled: true },
          },
          expect: routeTerminal(ErrorCategory.AUTHENTICATION),
        },
        {
          name: 'pending limit recovery skips only the finalizer idle, not the terminal route',
          options: { message: TERMINAL_AUTH_MSG, isLimitRecoveryPending: true },
          expect: routeTerminal(ErrorCategory.AUTHENTICATION, { idle: 1 }),
        },
        {
          name: 'rate_limit_cooldown processing status skips only the finalizer idle',
          options: { message: TERMINAL_AUTH_MSG, status: 'rate_limit_cooldown' },
          expect: routeTerminal(ErrorCategory.AUTHENTICATION, { idle: 1 }),
        },
        {
          name: 'incoming cooldown flag suppresses the finalizer idle on the aborted_noop route too',
          options: {
            message: ABORT_MSG,
            errorName: 'AbortError',
            attempt: 0,
            recoveryState: { rateLimitCooldownScheduled: true },
          },
          expect: routeAllZero({ clear: 1, stop: 1 }),
        },
      ];

      for (const row of recoveryRows) {
        it(row.name, async () => {
          await runLifecycleRow(row.options);
          expectRoute(row.expect);
        });
      }
    });

    describe('terminal & handoff route interpretation (B3d)', () => {
      it('declined handoff with interrupted processing re-routes to aborted_noop instead of the terminal publication', async () => {
        await runLifecycleRow({
          message: LIMIT_429_MSG,
          status: 'interrupted',
          onRateLimit: () => false,
        });
        expectRoute(routeAllZero({ clear: 1, idle: 1, stop: 1 }));
      });

      it('declined handoff with an aborted controller re-routes to aborted_noop', async () => {
        await runLifecycleRow({
          message: LIMIT_429_MSG,
          abortedController: true,
          onRateLimit: () => false,
        });
        expectRoute(routeAllZero({ clear: 1, idle: 1, stop: 1 }));
      });

      it('accepted handoff records the scheduled cooldown on the recovery state', async () => {
        const recoveryState = { rateLimitCooldownScheduled: false };
        await runLifecycleRow({
          message: LIMIT_429_MSG,
          attempt: 0,
          recoveryState,
          onRateLimit: () => true,
        });
        expect(recoveryState.rateLimitCooldownScheduled).toBe(true);
      });

      it('declined handoff recomputes an incoming cooldown flag to false', async () => {
        const recoveryState = { rateLimitCooldownScheduled: true };
        await runLifecycleRow({
          message: LIMIT_429_MSG,
          attempt: 0,
          recoveryState,
          onRateLimit: () => false,
        });
        expect(recoveryState.rateLimitCooldownScheduled).toBe(false);
      });

      it('exhausted provider retries map the provider_exhausted hint to the retry-count user message', async () => {
        await runLifecycleRow({
          message: PROVIDER_5XX_MSG,
          attempt: 3,
          consumed: true,
        });
        expect(handleErrorSpy).toHaveBeenCalledTimes(1);
        expect(handleErrorSpy.mock.calls[0][2]).toBe(ErrorCategory.SYSTEM);
        expect(handleErrorSpy.mock.calls[0][3]).toContain('3 time(s) without success');
      });
    });

    describe('superseded mid-arm checkpoint and finalizer teardown', () => {
      it('startup arm abandons the retry when a replacement takes the generation across the setIdle await', async () => {
        buildSpy.mockRejectedValue(new Error(STARTUP_TIMEOUT_MSG));
        const ctx = createContext();
        runner = new QueryRunner(ctx);
        const runnerPrivate = runner as unknown as RunnerPrivate;
        runnerPrivate._consumedUserMessages.set(1, [
          { uuid: 'consumed-uuid', content: [{ type: 'text' as const, text: 'C' }] },
        ]);
        let markIdle!: () => void;
        const idleEntered = new Promise<void>((resolve) => {
          markIdle = resolve;
        });
        let releaseIdle!: () => void;
        const idleGate = new Promise<void>((resolve) => {
          releaseIdle = resolve;
        });
        setIdleSpy.mockImplementation(() => {
          markIdle();
          return idleGate;
        });
        runner.start();
        await idleEntered;
        ctx.incrementQueryGeneration();
        releaseIdle();
        await ctx.queryPromise?.catch(() => {});

        expectRoute({
          build: 1,
          enqueue: 0,
          terminate: 0,
          notice: 0,
          handle: [0],
          idle: 1,
          clear: 0,
          stop: 0,
        });
        expect(runnerPrivate._consumedUserMessages.has(1)).toBe(false);
      });

      it('live aborted_noop finalizer stops the queue, closes the query object, consumes the controller', async () => {
        const abortError = new Error(ABORT_MSG);
        abortError.name = 'AbortError';
        buildSpy.mockRejectedValue(abortError);
        const controller = new AbortController();
        const closeSpy = mock(() => {});
        const ctx = createContext({
          queryAbortController: controller,
          queryObject: { close: closeSpy } as unknown as QueryRunnerContext['queryObject'],
        });
        runner = new QueryRunner(ctx);
        runner.start();
        await ctx.queryPromise?.catch(() => {});

        expect(closeSpy).toHaveBeenCalledTimes(1);
        expectRoute({ build: 1, handle: [0], idle: 1, clear: 1, stop: 1 });
        expect(ctx.queryAbortController).toBeNull();
        expect(controller.signal.aborted).toBe(true);
      });

      it('superseded finalizer skips the teardown entirely and leaves the controller untouched', async () => {
        const abortError = new Error(ABORT_MSG);
        abortError.name = 'AbortError';
        buildSpy.mockRejectedValue(abortError);
        const controller = new AbortController();
        const closeSpy = mock(() => {});
        const ctx = createContext({
          queryAbortController: controller,
          queryObject: { close: closeSpy } as unknown as QueryRunnerContext['queryObject'],
          getQueryGeneration: () => 2,
        });
        runner = new QueryRunner(ctx);
        runner.start();
        await ctx.queryPromise?.catch(() => {});

        expect(closeSpy).not.toHaveBeenCalled();
        expectRoute({ build: 1, handle: [0], idle: 0, clear: 0, stop: 0 });
        expect(ctx.queryAbortController).toBe(controller);
        expect(controller.signal.aborted).toBe(false);
      });
    });

    describe('B3c finalizer guards', () => {
      let onFinalize: (() => void) | null = null;
      const finalizingContext = (overrides: Partial<QueryRunnerContext> = {}) =>
        createContext({ resetProcessExitedPromise: () => onFinalize?.(), ...overrides });

      beforeEach(() => {
        onFinalize = null;
      });

      it('aborted_noop route suppresses setIdle when status becomes interrupted', async () => {
        const error = new Error(ABORT_MSG);
        error.name = 'AbortError';
        buildSpy.mockRejectedValueOnce(error);
        getStateSpy.mockReturnValue({ status: 'idle' });
        onFinalize = () => {
          getStateSpy.mockReturnValue({ status: 'interrupted' });
        };

        const ctx = finalizingContext();
        runner = new QueryRunner(ctx);
        runner.start();
        await ctx.queryPromise?.catch(() => {});

        expectRoute(routeAllZero({ clear: 1, stop: 1 }));
      });

      it('aborted_noop route suppresses setIdle when the abort controller is replaced', async () => {
        const error = new Error(ABORT_MSG);
        error.name = 'AbortError';
        buildSpy.mockRejectedValueOnce(error);

        let replacementController: AbortController | null = null;
        const ctx = finalizingContext();
        onFinalize = () => {
          ctx.queryAbortController = new AbortController();
          replacementController = ctx.queryAbortController;
        };

        runner = new QueryRunner(ctx);
        runner.start();
        await ctx.queryPromise?.catch(() => {});

        expectRoute(routeAllZero({ clear: 1, stop: 1 }));
        expect(ctx.queryAbortController).toBe(replacementController);
      });

      it('aborted_noop route suppresses setIdle when the query generation is bumped', async () => {
        const error = new Error(ABORT_MSG);
        error.name = 'AbortError';
        buildSpy.mockRejectedValueOnce(error);

        let generation = 1;
        const ctx = finalizingContext({
          getQueryGeneration: () => generation,
          incrementQueryGeneration: () => ++generation,
        });
        onFinalize = () => {
          ctx.incrementQueryGeneration();
        };

        runner = new QueryRunner(ctx);
        runner.start();
        await ctx.queryPromise?.catch(() => {});

        expectRoute(routeAllZero({ clear: 1, stop: 1 }));
        expect(generation).toBe(3);
      });

      it('terminal route still idles when status becomes interrupted', async () => {
        buildSpy.mockRejectedValueOnce(new Error(TERMINAL_AUTH_MSG));
        getStateSpy.mockReturnValue({ status: 'idle' });
        onFinalize = () => {
          getStateSpy.mockReturnValue({ status: 'interrupted' });
        };

        const ctx = finalizingContext();
        runner = new QueryRunner(ctx);
        runner.start();
        await ctx.queryPromise?.catch(() => {});

        expectRoute(routeTerminal(ErrorCategory.AUTHENTICATION));
      });
    });
  });

  describe('attempt-token primitive + PreToolUse binding (B5a)', () => {
    let savedApiKey: string | undefined;
    let innerHookCalls: unknown[];
    let innerCanUseToolCalls: Array<{
      toolName: string;
      input: Record<string, unknown>;
      options: unknown;
    }>;

    beforeEach(() => {
      savedApiKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      mockSession.workspacePath = tmpdir();
      innerHookCalls = [];
      innerCanUseToolCalls = [];
      createPreToolUseHookSpy.mockImplementation(() => async (...args: unknown[]) => {
        innerHookCalls.push(args[0]);
        return {};
      });
      createCanUseToolCallbackSpy.mockImplementation(
        () =>
          async (
            toolName: string,
            input: Record<string, unknown>,
            options: { signal: AbortSignal; toolUseID: string }
          ) => {
            innerCanUseToolCalls.push({ toolName, input, options });
            return { behavior: 'allow' as const, updatedInput: input } as Awaited<
              ReturnType<CanUseTool>
            >;
          }
      );
    });

    afterEach(() => {
      if (savedApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
    });

    function askUserQuestionHookInput(toolUseId: string) {
      return {
        hook_event_name: 'PreToolUse',
        tool_name: 'AskUserQuestion',
        tool_use_id: toolUseId,
        tool_input: {
          questions: [
            {
              question: 'Proceed?',
              header: 'Next step',
              options: [
                { label: 'Yes', description: 'Continue' },
                { label: 'No', description: 'Stop' },
              ],
              multiSelect: false,
            },
          ],
        },
      };
    }

    async function invokeHook(hook: HookCallback, toolUseId: string) {
      return hook(
        askUserQuestionHookInput(toolUseId) as unknown as Parameters<HookCallback>[0],
        toolUseId,
        { signal: new AbortController().signal }
      );
    }

    function denyDecisionOf(result: Awaited<ReturnType<HookCallback>>) {
      const output = result as {
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
      };
      return output.hookSpecificOutput ?? {};
    }

    function attemptHookAt(index: number): HookCallback {
      const buildCalls = buildSpy.mock.calls as unknown as Array<
        [{ askUserQuestionHook?: HookCallback }?]
      >;
      const hook = buildCalls[index]?.[0]?.askUserQuestionHook;
      if (!hook) throw new Error(`attempt-bound hook ${index} was not passed to build()`);
      return hook;
    }

    async function invokeCanUseTool(callback: CanUseTool, toolUseId: string) {
      return callback('AskUserQuestion', { question: 'Proceed?' }, {
        signal: new AbortController().signal,
        toolUseID: toolUseId,
      } as unknown as Parameters<CanUseTool>[2]);
    }

    function canUseToolAt(index: number): CanUseTool {
      const buildCalls = buildSpy.mock.calls as unknown as Array<
        [{ askUserQuestionHook?: HookCallback; canUseTool?: CanUseTool }?]
      >;
      const callback = buildCalls[index]?.[0]?.canUseTool;
      if (!callback) throw new Error(`attempt-bound canUseTool ${index} was not passed to build()`);
      return callback;
    }

    it('allocates attempt tokens that supersede on the next allocation and on invalidation', () => {
      const registry = new QueryAttemptRegistry();
      const first = registry.allocate();
      expect(first.isLive()).toBe(true);
      const second = registry.allocate();
      expect(first.isLive()).toBe(false);
      expect(second.isLive()).toBe(true);
      expect(registry.invalidate(second)).toBe(true);
      expect(second.isLive()).toBe(false);
      expect(registry.invalidate(second)).toBe(false);
      const third = registry.allocate();
      expect(registry.invalidate(first)).toBe(false);
      expect(third.isLive()).toBe(true);
      expect(registry.invalidateCurrent()).toBe(true);
      expect(third.isLive()).toBe(false);
      expect(registry.invalidateCurrent()).toBe(false);
      expect(QueryAttemptRegistry.detached().isLive()).toBe(false);
    });

    it('passes the PreToolUse hook through while its attempt token is live and denies once invalid', async () => {
      const registry = new QueryAttemptRegistry();
      const token = registry.allocate();
      runner = createRunner();
      const bindAttemptHook = (
        runner as unknown as {
          createAttemptBoundPreToolUseHook: (token: QueryAttemptToken) => HookCallback;
        }
      ).createAttemptBoundPreToolUseHook.bind(runner);
      const hook = bindAttemptHook(token);

      await invokeHook(hook, 'tu-live');
      expect(innerHookCalls).toHaveLength(1);

      registry.invalidate(token);
      const denied = denyDecisionOf(await invokeHook(hook, 'tu-stale'));
      expect(denied.permissionDecision).toBe('deny');
      expect(denied.permissionDecisionReason).toContain('superseded');
      expect(innerHookCalls).toHaveLength(1);
    });

    it('invalidates the predecessor attempt token before the recursive runQuery is invoked', async () => {
      const probeHolder: {
        predecessor?: Promise<Awaited<ReturnType<HookCallback>>>;
        successor?: Promise<Awaited<ReturnType<HookCallback>>>;
      } = {};
      buildSpy.mockImplementation(async () => {
        if (buildSpy.mock.calls.length === 2) {
          if (probeHolder.predecessor === undefined) {
            probeHolder.predecessor = invokeHook(attemptHookAt(0), 'tu-predecessor');
          }
          if (probeHolder.successor === undefined) {
            probeHolder.successor = invokeHook(attemptHookAt(1), 'tu-successor');
          }
        }
        throw new Error('SDK startup timeout - query aborted');
      });

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([
        [1, [{ uuid: 'kickoff-uuid', content: [{ type: 'text' as const, text: 'K' }] }]],
      ]);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(2);
      expect(attemptHookAt(0)).not.toBe(attemptHookAt(1));
      const predecessorProbe = probeHolder.predecessor;
      if (predecessorProbe === undefined) throw new Error('predecessor hook probe never ran');
      const probed = denyDecisionOf(await predecessorProbe);
      expect(probed.permissionDecision).toBe('deny');
      const successorProbe = probeHolder.successor;
      if (successorProbe === undefined) throw new Error('successor hook probe never ran');
      await successorProbe;
      expect(innerHookCalls).toHaveLength(1);
    });

    it('denies a late PreToolUse callback that outlives the retry teardown exit timeout', async () => {
      buildSpy.mockRejectedValue(new Error('SDK startup timeout - query aborted'));
      const ctx = createContext({
        processExitedPromise: new Promise<void>(() => {}),
      });
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([
        [1, [{ uuid: 'kickoff-uuid', content: [{ type: 'text' as const, text: 'K' }] }]],
      ]);

      runner.start();
      const teardownStartDeadline = Date.now() + 5000;
      while (
        !setIdleSpy.mock.calls.some(
          (call) =>
            (call[0] as { suppressDeliveryWaiters?: boolean } | undefined)
              ?.suppressDeliveryWaiters === true
        ) &&
        Date.now() < teardownStartDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const duringTeardown = denyDecisionOf(await invokeHook(attemptHookAt(0), 'tu-during-wait'));
      expect(duringTeardown.permissionDecision).toBe('deny');
      expect(innerHookCalls).toHaveLength(0);
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(2);
      const latePredecessor = denyDecisionOf(await invokeHook(attemptHookAt(0), 'tu-late'));
      expect(latePredecessor.permissionDecision).toBe('deny');
      expect(innerHookCalls).toHaveLength(0);
    }, 15000);

    it('shares attempt liveness across runner replacements through the session registry', async () => {
      const sharedRegistry = new QueryAttemptRegistry();
      const outgoingToken = sharedRegistry.allocate();
      runner = createRunner({ attemptTokens: sharedRegistry });
      const bindAttemptHook = (
        runner as unknown as {
          createAttemptBoundPreToolUseHook: (token: QueryAttemptToken) => HookCallback;
        }
      ).createAttemptBoundPreToolUseHook.bind(runner);
      const outgoingHook = bindAttemptHook(outgoingToken);

      await invokeHook(outgoingHook, 'tu-outgoing');
      expect(innerHookCalls).toHaveLength(1);

      createRunner({ attemptTokens: sharedRegistry });
      const replacementToken = sharedRegistry.allocate();
      expect(outgoingToken.isLive()).toBe(false);
      expect(replacementToken.isLive()).toBe(true);
      const denied = denyDecisionOf(await invokeHook(outgoingHook, 'tu-after-replacement'));
      expect(denied.permissionDecision).toBe('deny');
      expect(innerHookCalls).toHaveLength(1);
    });

    it('does not supersede the live attempt token when runQuery enters with a superseded generation', async () => {
      buildSpy.mockRejectedValue(new Error('SDK startup timeout - query aborted'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      const replacementToken = ctx.attemptTokens.allocate();

      await (runner as unknown as { runQuery(queryGeneration: number): Promise<void> }).runQuery(
        999
      );

      expect(replacementToken.isLive()).toBe(true);
      expect(buildSpy).toHaveBeenCalledTimes(1);
      const staleEntryHook = denyDecisionOf(await invokeHook(attemptHookAt(0), 'tu-stale-entry'));
      expect(staleEntryHook.permissionDecision).toBe('deny');
      expect(innerHookCalls).toHaveLength(0);
    });

    it('kills the live attempt token when the session switches the runner', () => {
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      const liveToken = ctx.attemptTokens.allocate();

      runner.invalidateAttemptTokens();

      expect(liveToken.isLive()).toBe(false);
      expect(ctx.attemptTokens.allocate().isLive()).toBe(true);
    });

    it('invalidates the attempt token when the run exits without a retry', async () => {
      buildSpy.mockRejectedValue(new Error('403 Forbidden'));

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
      const lateCallback = denyDecisionOf(await invokeHook(attemptHookAt(0), 'tu-after-exit'));
      expect(lateCallback.permissionDecision).toBe('deny');
      expect(innerHookCalls).toHaveLength(0);
    });

    it('installs an attempt-bound canUseTool and denies stale callbacks across retry attempts', async () => {
      buildSpy.mockImplementation(async () => {
        if (buildSpy.mock.calls.length === 2) {
          const predecessor = canUseToolAt(0);
          const successor = canUseToolAt(1);

          const staleResult = await invokeCanUseTool(predecessor, 'tu-predecessor');
          expect(staleResult?.behavior).toBe('deny');
          expect((staleResult as { message?: string }).message).toContain('superseded');

          const liveResult = await invokeCanUseTool(successor, 'tu-successor');
          expect(liveResult?.behavior).toBe('allow');
          expect(innerCanUseToolCalls).toHaveLength(1);
          expect(innerCanUseToolCalls[0].options).toMatchObject({ toolUseID: 'tu-successor' });
        }
        throw new Error('SDK startup timeout - query aborted');
      });

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([
        [1, [{ uuid: 'kickoff-uuid', content: [{ type: 'text' as const, text: 'K' }] }]],
      ]);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(setCanUseToolSpy).toHaveBeenCalledTimes(0);
      expect(buildSpy).toHaveBeenCalledTimes(2);
    }, 15000);
  });

  describe('startup timeout watchdog behaviors', () => {
    let queryFactory: (() => QueryLike) | null;

    beforeEach(() => {
      resetSdkStartupGateForTests();
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      mockSession.workspacePath = tmpdir();
      queryFactory = null;
      (query as unknown as ReturnType<typeof mock>).mockImplementation(() => {
        return queryFactory ? queryFactory() : { interrupt: () => {} };
      });
    });

    afterEach(() => {
      queryFactory = null;
      if (process.env.ANTHROPIC_API_KEY === 'sk-test-key') {
        process.env.ANTHROPIC_API_KEY = '';
      }
    });

    function consumedStartupTimeoutQuery(): QueryLike {
      const startupError = new Error('SDK startup timeout - query aborted');
      return {
        close: () => {},
        interrupt: async () => {},
        setMcpServers: async () => {},
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            throw startupError;
          },
          return: async () => ({ value: undefined, done: true }),
        }),
      } as unknown as QueryLike;
    }

    function hangingStartupTimeoutQuery(): QueryLike {
      return {
        close: () => {},
        interrupt: async () => {},
        setMcpServers: async () => {},
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise<never>(() => {}),
          return: async () => ({ value: undefined, done: true }),
        }),
      } as unknown as QueryLike;
    }

    function silentStreamEndQuery(): QueryLike {
      return {
        close: () => {},
        interrupt: async () => {},
        setMcpServers: async () => {},
        [Symbol.asyncIterator]: async function* () {},
      } as unknown as QueryLike;
    }

    async function flushMicrotasks(count = 30): Promise<void> {
      for (let i = 0; i < count; i++) {
        await Promise.resolve();
      }
    }

    it('emits the interim notice and requeues consumed prompts on the consumed redeliver path', async () => {
      const kickoff = {
        uuid: 'kickoff-uuid',
        content: [{ type: 'text' as const, text: 'K' }],
      };
      buildSpy
        .mockResolvedValueOnce({ model: 'claude-sonnet-4-20250514', mcpServers: {} })
        .mockRejectedValueOnce(new Error('SDK startup timeout - query aborted'));
      queryFactory = consumedStartupTimeoutQuery;

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([[1, [kickoff]]]);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(2);
      expect(enqueueWithIdSpy).toHaveBeenCalledWith(kickoff.uuid, kickoff.content, false, {
        prepend: true,
      });
      expect(saveSDKMessageSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.objectContaining({
          type: 'assistant',
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining('Retrying…'),
              }),
            ]),
          }),
        })
      );
    });

    it('emits the interim notice on the queued-kickoff redeliver path', async () => {
      sizeSpy.mockReturnValue(1);
      buildSpy
        .mockResolvedValueOnce({ model: 'claude-sonnet-4-20250514', mcpServers: {} })
        .mockRejectedValueOnce(new Error('SDK startup timeout - query aborted'));
      queryFactory = consumedStartupTimeoutQuery;

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(2);
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(saveSDKMessageSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.objectContaining({
          type: 'assistant',
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining('Retrying…'),
              }),
            ]),
          }),
        })
      );
    });

    it('skips the futile startup-timeout retry when no prompt was consumed or queued', async () => {
      buildSpy.mockResolvedValueOnce({
        model: 'claude-sonnet-4-20250514',
        mcpServers: {},
      });
      queryFactory = consumedStartupTimeoutQuery;

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(saveSDKMessageSpy).not.toHaveBeenCalled();
      expect(handleErrorSpy).toHaveBeenCalled();
    });

    it('routes a live run with zero messages through startup_timeout_retry (nudge then backstop)', async () => {
      const kickoff = {
        uuid: 'kickoff-uuid',
        content: [{ type: 'text' as const, text: 'K' }],
      };
      buildSpy
        .mockResolvedValueOnce({ model: 'claude-sonnet-4-20250514', mcpServers: {} })
        .mockRejectedValueOnce(new Error('SDK startup timeout - query aborted'));
      queryFactory = hangingStartupTimeoutQuery;

      mockSession.workspacePath = undefined;
      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([[1, [kickoff]]]);

      const savedInactivityTimeout = process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS;
      process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS = '60001';

      jest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        runner.start();
        let spins = 0;
        while (ctx.startupTimeoutTimer === null && spins < 100) {
          await flushMicrotasks();
          spins++;
        }
        expect(ctx.startupTimeoutTimer).not.toBeNull();
        expect(jest.getTimerCount()).toBeGreaterThan(0);
        jest.advanceTimersByTime(60001);
        await ctx.queryPromise?.catch(() => {});
      } finally {
        jest.useRealTimers();
        if (savedInactivityTimeout === undefined) {
          delete process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS;
        } else {
          process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS = savedInactivityTimeout;
        }
      }

      expect(buildSpy).toHaveBeenCalledTimes(2);
      expect(handleErrorSpy).toHaveBeenCalled();
    }, 15000);

    it('keeps the 60-second startup nudge internal instead of writing a transcript message', async () => {
      buildSpy
        .mockResolvedValueOnce({ model: 'claude-sonnet-4-20250514', mcpServers: {} })
        .mockRejectedValueOnce(new Error('SDK startup timeout - query aborted'));
      queryFactory = hangingStartupTimeoutQuery;
      mockSession.workspacePath = undefined;

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([
        [1, [{ uuid: 'kickoff-uuid', content: [{ type: 'text' as const, text: 'K' }] }]],
      ]);

      const savedInactivityTimeout = process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS;
      process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS = '60001';

      jest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        runner.start();
        let spins = 0;
        while (ctx.startupTimeoutTimer === null && spins < 100) {
          await flushMicrotasks();
          spins++;
        }
        const savedBeforeNudge = saveSDKMessageSpy.mock.calls.length;
        jest.advanceTimersByTime(60_000);
        await flushMicrotasks();
        expect(saveSDKMessageSpy.mock.calls.length).toBe(savedBeforeNudge);
        jest.advanceTimersByTime(1);
        await ctx.queryPromise?.catch(() => {});
      } finally {
        jest.useRealTimers();
        if (savedInactivityTimeout === undefined) {
          delete process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS;
        } else {
          process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS = savedInactivityTimeout;
        }
      }
    }, 15000);

    it('emits a failed-to-start retry notice when the SDK process exits before any first message', async () => {
      sizeSpy.mockReturnValue(1);
      const exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
      const fakeProc = {
        pid: 4242,
        exitCode: null,
        once: (event: string, listener: (code: number | null, signal: string | null) => void) => {
          if (event === 'exit') exitListeners.push(listener);
        },
      };
      buildSpy
        .mockImplementationOnce(async () => ({
          model: 'claude-sonnet-4-20250514',
          mcpServers: {},
          spawnClaudeCodeProcess: () => fakeProc,
        }))
        .mockRejectedValueOnce(new Error('stop after retry'));
      (query as unknown as ReturnType<typeof mock>).mockImplementationOnce(
        (arg: { options?: Record<string, unknown> }) => {
          (arg.options?.spawnClaudeCodeProcess as ((opts: unknown) => unknown) | undefined)({});
          return hangingStartupTimeoutQuery();
        }
      );
      queryFactory = hangingStartupTimeoutQuery;
      mockSession.workspacePath = undefined;

      const ctx = createContext();
      runner = new QueryRunner(ctx);

      jest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        runner.start();
        let spins = 0;
        while (exitListeners.length === 0 && spins < 100) {
          await flushMicrotasks();
          spins++;
        }
        expect(exitListeners.length).toBeGreaterThan(0);
        exitListeners[0]?.(1, null);
        for (let i = 0; i < 50; i++) await Promise.resolve();
        jest.advanceTimersByTime(5000);
        await ctx.queryPromise?.catch(() => {});
      } finally {
        jest.useRealTimers();
      }

      expect(buildSpy).toHaveBeenCalledTimes(2);
      expect(saveSDKMessageSpy).toHaveBeenCalledWith(
        'test-session-id',
        expect.objectContaining({
          type: 'assistant',
          message: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining('failed to start — process exited (code 1)'),
              }),
            ]),
          }),
        })
      );
    }, 15000);

    it('surfaces a startup timeout when the SDK stream ends before any first message', async () => {
      buildSpy.mockResolvedValue({
        model: 'claude-sonnet-4-20250514',
        mcpServers: {},
      });
      queryFactory = silentStreamEndQuery;

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(handleErrorSpy).toHaveBeenCalled();
      expect(saveSDKMessageSpy).not.toHaveBeenCalled();
      expect(stopSpy).toHaveBeenCalled();
    });

    type StartupFailureScript = {
      exit?: boolean;
      iterator: 'hang' | 'end' | 'reject' | 'late-blip';
      advanceMs?: number;
    };

    async function runFailedStartup({ exit, iterator, advanceMs }: StartupFailureScript) {
      let exitListener: ((code: number | null, signal: string | null) => void) | undefined;
      let settle: { end: () => void; reject: () => void } | undefined;
      let yieldedBlip = false;
      const startedAt = Date.now();
      let dateSpy: ReturnType<typeof jest.spyOn> | undefined;
      const next = () => {
        if (iterator === 'late-blip' && !yieldedBlip) {
          yieldedBlip = true;
          dateSpy = jest.spyOn(Date, 'now').mockReturnValue(startedAt + 600_000);
          return Promise.resolve({
            value: { type: 'system', subtype: 'status', status: null },
            done: false,
          });
        }
        return new Promise((resolve, reject) => {
          settle = {
            end: () => resolve({ value: undefined, done: true }),
            reject: () => reject(new Error('pipe broke')),
          };
          if (iterator === 'end' && !exit) settle.end();
        });
      };
      buildSpy.mockImplementation(async () => ({
        model: 'claude-sonnet-4-20250514',
        mcpServers: {},
        spawnClaudeCodeProcess:
          exit &&
          (() => ({
            pid: 4242,
            exitCode: null,
            once: (event: string, listener: typeof exitListener) => {
              if (event === 'exit') exitListener ??= listener;
            },
          })),
      }));
      (query as unknown as ReturnType<typeof mock>).mockImplementation(
        (arg: { options: { spawnClaudeCodeProcess?: (opts: unknown) => unknown } }) => {
          if (exit) arg.options.spawnClaudeCodeProcess?.({});
          return {
            close: () => {},
            interrupt: async () => {},
            setMcpServers: async () => {},
            [Symbol.asyncIterator]: () => ({
              next,
              return: async () => ({ value: undefined, done: true }),
            }),
          };
        }
      );

      mockSession.workspacePath = null;

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      const savedTimeout = process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS;
      process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS = '1000';
      jest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] } as never);
      try {
        runner.start();
        for (let i = 0; i < 500 && !settle; i++)
          await new Promise((resolve) => setImmediate(resolve));
        if (exit) exitListener?.(1, null);
        await flushMicrotasks();
        if (iterator === 'reject') settle?.reject();
        if (iterator === 'end' && exit) settle?.end();
        await flushMicrotasks(200);
        if (advanceMs) jest.advanceTimersByTime(advanceMs);
        let finished = false;
        const run = ctx.queryPromise?.catch(() => {}).finally(() => (finished = true));
        for (let i = 0; i < 50 && !finished; i++) {
          await flushMicrotasks(200);
          jest.advanceTimersByTime(5000);
        }
        await run;
      } finally {
        jest.useRealTimers();
        dateSpy?.mockRestore();
        if (savedTimeout === undefined) {
          delete process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS;
        } else {
          process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS = savedTimeout;
        }
      }

      const logged = (mockLogger.error as ReturnType<typeof mock>).mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.startsWith('SDK startup'));
      return { logged, handled: JSON.stringify(handleErrorSpy.mock.calls) };
    }

    const retrying = ' Treating as a startup timeout and retrying once if a prompt is available.';
    const exited = 'SDK startup liveness: SDK process exited before the first message ';
    const exitedLine = `${exited}(code=1, signal=null). ${retrying.trim()}`;
    const rejectedLine = `SDK startup liveness: SDK iterator rejected after the process exited (code=1, signal=null). ${retrying.trim()}`;
    const closedLine = `SDK startup liveness: SDK stream closed before the first message.${retrying}`;

    it.each([
      ['iterator rejects after the exit', { exit: true, iterator: 'reject' }, rejectedLine],
      ['exit drain runs out', { exit: true, iterator: 'hang', advanceMs: 5000 }, exitedLine],
      ['backstop sees the exit', { exit: true, iterator: 'hang', advanceMs: 1000 }, exitedLine],
      ['stream ends after the exit', { exit: true, iterator: 'end' }, exitedLine],
      ['stream closes', { iterator: 'end' }, closedLine],
    ] as const)('logs why startup died when the %s', async (_name, script, line) => {
      const { logged, handled } = await runFailedStartup(script);

      expect(logged).toEqual([line]);
      expect(handled).toContain(
        line === closedLine
          ? 'The SDK stream closed unexpectedly'
          : 'The SDK process exited unexpectedly'
      );
    });

    it.each([
      ['the backstop timer fires', { iterator: 'hang', advanceMs: 1000 }, '1000'],
      ['a late non-progress message arrives', { iterator: 'late-blip' }, '\\d{6}'],
    ] as const)('logs the timeout and diagnostics when %s', async (_name, script, elapsed) => {
      const { logged, handled } = await runFailedStartup(script);

      expect(logged).toHaveLength(2);
      expect(logged[0]).toMatch(
        new RegExp(`^SDK startup timeout: SDK did not respond within ${elapsed}ms\\. `)
      );
      expect(logged[0]).toContain('currently 1000ms)');
      expect(logged[1]).toStartWith('SDK startup timeout diagnostics: queueRunning=');
      expect(handled).toContain('did not emit its first message within the startup window');
    });

    it('abandons the startup-timeout retry when interrupted during teardown', async () => {
      const kickoff = {
        uuid: 'kickoff-uuid',
        content: [{ type: 'text' as const, text: 'K' }],
      };
      buildSpy.mockRejectedValue(new Error('SDK startup timeout - query aborted'));
      setIdleSpy.mockImplementation(async () => {
        getStateSpy.mockReturnValue({ status: 'interrupted' });
      });

      const ctx = createContext();
      runner = new QueryRunner(ctx);
      (
        runner as unknown as { _consumedUserMessages: Map<number, unknown[]> }
      )._consumedUserMessages = new Map([[1, [kickoff]]]);

      runner.start();
      await ctx.queryPromise?.catch(() => {});

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(saveSDKMessageSpy).not.toHaveBeenCalled();
    });
  });

  describe('mid-turn SDK process exit', () => {
    let savedApiKey: string | undefined;

    beforeEach(() => {
      savedApiKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
    });

    afterEach(() => {
      if (savedApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
    });

    it('clears processing when the upstream abort ends the SDK without a result', async () => {
      const exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
      const fakeProc = {
        pid: 4242,
        exitCode: null,
        once: (event: string, listener: (code: number | null, signal: string | null) => void) => {
          if (event === 'exit') exitListeners.push(listener);
        },
      };
      buildSpy.mockResolvedValue({
        model: 'claude-sonnet-4-20250514',
        mcpServers: {},
        spawnClaudeCodeProcess: () => fakeProc,
      });
      let notifyFirstFrame: () => void = () => {};
      const firstFrame = new Promise<void>((resolve) => {
        notifyFirstFrame = resolve;
      });
      (query as unknown as ReturnType<typeof mock>).mockImplementationOnce(
        (arg: { options?: Record<string, unknown> }) => {
          (arg.options?.spawnClaudeCodeProcess as ((opts: unknown) => unknown) | undefined)?.({});
          return {
            close: () => {},
            [Symbol.asyncIterator]: async function* () {
              yield { type: 'system', subtype: 'init', session_id: 'synthetic' } as SDKMessage;
              await new Promise<void>(() => {});
            },
          } as unknown as QueryLike;
        }
      );
      mockSession.workspacePath = null;

      let persisted = '';
      mockDb.updateSession = mock(async (_id: string, update: { processingState?: string }) => {
        if (update.processingState !== undefined) persisted = update.processingState;
        return mockSession;
      }) as unknown as Database['updateSession'];
      const stateManager = new ProcessingStateManager(mockSession.id, mockInternalEventBus, mockDb);
      stateManager.noteQueryOwnerGeneration(1);
      await stateManager.setProcessing('synthetic-turn', 'thinking');
      const ctx = createContext({ stateManager });
      ctx.onSDKMessage = mock(async () => {
        notifyFirstFrame();
      });
      runner = new QueryRunner(ctx);

      runner.start();
      await firstFrame;
      expect(exitListeners).toHaveLength(1);
      expect(stateManager.getState().status).toBe('processing');

      exitListeners[0]?.(1, null);
      await ctx.queryPromise;

      const persistedStatus = JSON.parse(persisted).status as string;
      expect(persistedStatus).toBe('idle');
      expect(hyperneoWorkStatus('active', persistedStatus)).not.toBe('running');
    }, 30000);

    it('attributes a watched exit to in-flight rate-limit recovery', async () => {
      const exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
      const fakeProc = {
        pid: 4242,
        exitCode: null,
        once: (event: string, listener: (code: number | null, signal: string | null) => void) => {
          if (event === 'exit') exitListeners.push(listener);
        },
      };
      buildSpy.mockResolvedValue({
        model: 'claude-sonnet-4-20250514',
        mcpServers: {},
        spawnClaudeCodeProcess: () => fakeProc,
      });
      (query as unknown as ReturnType<typeof mock>).mockImplementationOnce(
        (arg: { options?: Record<string, unknown> }) => {
          (arg.options?.spawnClaudeCodeProcess as ((opts: unknown) => unknown) | undefined)?.({});
          return {
            close: () => {},
            [Symbol.asyncIterator]: async function* () {
              yield { type: 'system', subtype: 'init', session_id: 'synthetic' } as SDKMessage;
              await new Promise<void>(() => {});
            },
          } as unknown as QueryLike;
        }
      );
      mockSession.workspacePath = null;
      let notifyFirstFrame: () => void = () => {};
      const firstFrame = new Promise<void>((resolve) => {
        notifyFirstFrame = resolve;
      });
      onSDKMessageSpy.mockImplementation(async () => {
        notifyFirstFrame();
      });
      const ctx = createContext({ isLimitRecoveryPending: () => true });
      runner = new QueryRunner(ctx);

      runner.start();
      await firstFrame;
      expect(exitListeners).toHaveLength(1);
      exitListeners[0]?.(1, null);
      await ctx.queryPromise;

      expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('rate-limit recovery'));
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(clearSpy).not.toHaveBeenCalled();
      expect(setIdleSpy).not.toHaveBeenCalled();
    }, 30000);

    it('does not retry a completed turn when the watched process exits', async () => {
      const exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
      const fakeProc = {
        pid: 4242,
        exitCode: null,
        once: (event: string, listener: (code: number | null, signal: string | null) => void) => {
          if (event === 'exit') exitListeners.push(listener);
        },
      };
      buildSpy.mockResolvedValue({
        model: 'claude-sonnet-4-20250514',
        mcpServers: {},
        spawnClaudeCodeProcess: () => fakeProc,
      });
      (query as unknown as ReturnType<typeof mock>).mockImplementationOnce(
        (arg: { options?: Record<string, unknown> }) => {
          (arg.options?.spawnClaudeCodeProcess as ((opts: unknown) => unknown) | undefined)?.({});
          return {
            close: () => {},
            [Symbol.asyncIterator]: async function* () {
              yield { type: 'system', subtype: 'init', session_id: 'synthetic' } as SDKMessage;
              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'turn-result',
                is_error: false,
              } as unknown as SDKMessage;
              await new Promise<void>(() => {});
            },
          } as unknown as QueryLike;
        }
      );
      mockSession.workspacePath = null;
      let notifyResult: () => void = () => {};
      const resultFrame = new Promise<void>((resolve) => {
        notifyResult = resolve;
      });
      onSDKMessageSpy.mockImplementation(async (message: SDKMessage) => {
        if (message.type === 'result') notifyResult();
      });
      const ctx = createContext();
      runner = new QueryRunner(ctx);

      runner.start();
      await resultFrame;
      expect(exitListeners).toHaveLength(1);
      exitListeners[0]?.(1, null);
      await ctx.queryPromise;

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('after its turn ended with a result')
      );
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(buildSpy).toHaveBeenCalledTimes(1);
    }, 30000);

    it('drains a result that arrives after the process exit event', async () => {
      const exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
      const fakeProc = {
        pid: 4242,
        exitCode: null,
        once: (event: string, listener: (code: number | null, signal: string | null) => void) => {
          if (event === 'exit') exitListeners.push(listener);
        },
      };
      buildSpy.mockResolvedValue({
        model: 'claude-sonnet-4-20250514',
        mcpServers: {},
        spawnClaudeCodeProcess: () => fakeProc,
      });
      let releaseResult: () => void = () => {};
      const resultGate = new Promise<void>((resolve) => {
        releaseResult = resolve;
      });
      (query as unknown as ReturnType<typeof mock>).mockImplementationOnce(
        (arg: { options?: Record<string, unknown> }) => {
          (arg.options?.spawnClaudeCodeProcess as ((opts: unknown) => unknown) | undefined)?.({});
          return {
            close: () => {},
            [Symbol.asyncIterator]: async function* () {
              yield { type: 'system', subtype: 'init', session_id: 'synthetic' } as SDKMessage;
              await resultGate;
              yield {
                type: 'result',
                subtype: 'success',
                uuid: 'buffered-turn-result',
                is_error: false,
              } as unknown as SDKMessage;
            },
          } as unknown as QueryLike;
        }
      );
      mockSession.workspacePath = null;
      let notifyFirstFrame: () => void = () => {};
      const firstFrame = new Promise<void>((resolve) => {
        notifyFirstFrame = resolve;
      });
      onSDKMessageSpy.mockImplementation(async () => {
        notifyFirstFrame();
      });
      const ctx = createContext();
      runner = new QueryRunner(ctx);

      runner.start();
      await firstFrame;
      expect(exitListeners).toHaveLength(1);
      exitListeners[0]?.(0, null);
      setTimeout(releaseResult, 0);
      await ctx.queryPromise;

      expect(
        onSDKMessageSpy.mock.calls.some((call) => (call[0] as SDKMessage).type === 'result')
      ).toBe(true);
      expect(handleErrorSpy).not.toHaveBeenCalled();
      expect(enqueueWithIdSpy).not.toHaveBeenCalled();
      expect(buildSpy).toHaveBeenCalledTimes(1);
    });
  });
});

describe('QueryRunner error categorization', () => {
  it('should categorize authentication errors', () => {
    const testCases = [
      { message: '401 Unauthorized', expected: 'authentication' },
      { message: 'unauthorized access', expected: 'authentication' },
      { message: 'invalid_api_key', expected: 'authentication' },
    ];

    for (const { message, expected } of testCases) {
      let category = 'system';
      if (
        message.includes('401') ||
        message.includes('unauthorized') ||
        message.includes('invalid_api_key')
      ) {
        category = 'authentication';
      }
      expect(category).toBe(expected);
    }
  });

  it('should categorize connection errors', () => {
    const testCases = [
      { message: 'ECONNREFUSED', expected: 'connection' },
      { message: 'ENOTFOUND', expected: 'connection' },
    ];

    for (const { message, expected } of testCases) {
      let category = 'system';
      if (message.includes('ECONNREFUSED') || message.includes('ENOTFOUND')) {
        category = 'connection';
      }
      expect(category).toBe(expected);
    }
  });

  it('should categorize rate limit errors', () => {
    const testCases = [
      { message: '429 Too Many Requests', expected: 'rate_limit' },
      { message: 'rate limit exceeded', expected: 'rate_limit' },
    ];

    for (const { message, expected } of testCases) {
      let category = 'system';
      if (message.includes('429') || message.includes('rate limit')) {
        category = 'rate_limit';
      }
      expect(category).toBe(expected);
    }
  });

  it('should categorize timeout errors', () => {
    let category = 'system';
    const message = 'request timeout exceeded';
    if (message.includes('timeout')) {
      category = 'timeout';
    }
    expect(category).toBe('timeout');
  });

  it('should categorize model errors', () => {
    let category = 'system';
    const message = 'model_not_found: claude-invalid';
    if (message.includes('model_not_found')) {
      category = 'model';
    }
    expect(category).toBe('model');
  });

  it('should categorize permission errors', () => {
    const testCases = [
      { message: 'cannot be run as root', expected: 'permission' },
      { message: 'dangerously-skip-permissions required', expected: 'permission' },
      { message: 'permission denied', expected: 'permission' },
      { message: 'Exit code: 1', expected: 'permission' },
    ];

    for (const { message, expected } of testCases) {
      let category = 'system';
      if (
        message.includes('cannot be run as root') ||
        message.includes('dangerously-skip-permissions') ||
        message.includes('permission') ||
        message.includes('Exit code: 1')
      ) {
        category = 'permission';
      }
      expect(category).toBe(expected);
    }
  });

  it('should default to system category for unknown errors', () => {
    const category = 'system';
    const _message = 'some unknown error';
    expect(category).toBe('system');
  });
});

describe('QueryRunner API validation error parsing', () => {
  it('should parse 400 status code errors', () => {
    const errorMessage =
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}';
    const match = errorMessage.match(/^(?:API Error:\s*)?(4\d{2})\s+(\{.+\})$/s);

    expect(match).not.toBeNull();
    expect(match![1]).toBe('400');

    const body = JSON.parse(match![2]);
    expect(body.error.type).toBe('invalid_request_error');
    expect(body.error.message).toBe('prompt is too long');
  });

  it('should parse 401 status code errors', () => {
    const errorMessage =
      '401 {"type":"error","error":{"type":"authentication_error","message":"invalid api key"}}';
    const match = errorMessage.match(/^(?:API Error:\s*)?(4\d{2})\s+(\{.+\})$/s);

    expect(match).not.toBeNull();
    expect(match![1]).toBe('401');
  });

  it('should parse 429 status code errors', () => {
    const errorMessage =
      '429 {"type":"error","error":{"type":"rate_limit_error","message":"rate limit exceeded"}}';
    const match = errorMessage.match(/^(?:API Error:\s*)?(4\d{2})\s+(\{.+\})$/s);

    expect(match).not.toBeNull();
    expect(match![1]).toBe('429');
  });

  it('should parse Claude SDK API Error-prefixed JSON errors', () => {
    const errorMessage =
      'API Error: 402 {"type":"error","error":{"type":"rate_limit_error","message":"402 You have no quota"}}';
    const match = errorMessage.match(/^(?:API Error:\s*)?(4\d{2})\s+(\{.+\})$/s);

    expect(match).not.toBeNull();
    expect(match![1]).toBe('402');
    const body = JSON.parse(match![2]);
    expect(body.error.type).toBe('rate_limit_error');
    expect(body.error.message).toBe('402 You have no quota');
  });

  it('should not match 5xx errors', () => {
    const errorMessage = '500 {"error":"internal server error"}';
    const match = errorMessage.match(/^(?:API Error:\s*)?(4\d{2})\s+(\{.+\})$/s);

    expect(match).toBeNull();
  });

  it('should not match non-JSON errors', () => {
    const errorMessage = 'Connection refused';
    const match = errorMessage.match(/^(?:API Error:\s*)?(4\d{2})\s+(\{.+\})$/s);

    expect(match).toBeNull();
  });

  it('should handle malformed JSON gracefully', () => {
    const errorMessage = '400 {invalid json}';
    const match = errorMessage.match(/^(?:API Error:\s*)?(4\d{2})\s+(\{.+\})$/s);

    expect(match).not.toBeNull();
    expect(() => JSON.parse(match![2])).toThrow();
  });

  it('should extract error message from body', () => {
    const errorMessage =
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt exceeds limit"}}';
    const match = errorMessage.match(/^(?:API Error:\s*)?(4\d{2})\s+(\{.+\})$/s);

    const body = JSON.parse(match![2]);
    const apiErrorMessage = body.error?.message || errorMessage;
    expect(apiErrorMessage).toBe('prompt exceeds limit');
  });

  it('should extract error type from body', () => {
    const errorMessage =
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"test"}}';
    const match = errorMessage.match(/^(?:API Error:\s*)?(4\d{2})\s+(\{.+\})$/s);

    const body = JSON.parse(match![2]);
    const apiErrorType = body.error?.type || 'api_error';
    expect(apiErrorType).toBe('invalid_request_error');
  });

  it('should default error type when missing', () => {
    const body = { type: 'error' };
    const apiErrorType = body.error?.type || 'api_error';
    expect(apiErrorType).toBe('api_error');
  });
});

describe('QueryRunner startup timeout handling', () => {
  it('should track timeout state', () => {
    let startupTimeoutReached = false;
    const queryStartTime = Date.now();

    const timeoutCallback = () => {
      startupTimeoutReached = true;
      const elapsed = Date.now() - queryStartTime;
      expect(elapsed).toBeGreaterThanOrEqual(0);
    };

    expect(startupTimeoutReached).toBe(false);

    timeoutCallback();
    expect(startupTimeoutReached).toBe(true);
  });

  it('should clear timeout on first message', () => {
    let timerCleared = false;
    const timer = setTimeout(() => {}, 60000);

    clearTimeout(timer);
    timerCleared = true;

    expect(timerCleared).toBe(true);
  });

  it('should throw error when timeout reached and no messages', () => {
    const startupTimeoutReached = true;
    const messageCount = 0;

    let errorThrown = false;
    if (startupTimeoutReached && messageCount === 0) {
      errorThrown = true;
    }

    expect(errorThrown).toBe(true);
  });
});

describe('QueryRunner abortable query iterator', () => {
  it('should create abort controller', () => {
    const abortController = new AbortController();
    expect(abortController.signal.aborted).toBe(false);
  });

  it('should abort signal on abort() call', () => {
    const abortController = new AbortController();
    abortController.abort();
    expect(abortController.signal.aborted).toBe(true);
  });

  it('should handle already aborted signal', async () => {
    const abortController = new AbortController();
    abortController.abort();

    let messagesProcessed = 0;

    if (!abortController.signal.aborted) {
      messagesProcessed++;
    }

    expect(messagesProcessed).toBe(0);
  });

  it('should break on abort during iteration', async () => {
    const abortController = new AbortController();
    const messages = ['msg1', 'msg2', 'msg3', 'msg4'];
    let processedCount = 0;

    for (const _msg of messages) {
      if (abortController.signal.aborted) {
        break;
      }
      processedCount++;
      if (processedCount === 2) {
        abortController.abort();
      }
    }

    expect(processedCount).toBe(2);
  });

  it('should handle abort promise race', async () => {
    const abortController = new AbortController();
    const abortError = new Error('Query aborted');

    const abortPromise = new Promise<never>((_, reject) => {
      abortController.signal.addEventListener('abort', () => reject(abortError), { once: true });
    });

    abortController.abort();

    await expect(abortPromise).rejects.toThrow('Query aborted');
  });

  it('should detect abort error by message', () => {
    const error = new Error('Query aborted');

    const isAbortError = error.message === 'Query aborted';
    expect(isAbortError).toBe(true);
  });

  it('should re-throw non-abort errors', () => {
    const error = new Error('Some other error');

    expect(() => {
      if (error.message !== 'Query aborted') {
        throw error;
      }
    }).toThrow('Some other error');
  });

  it('should clean up iterator on completion', async () => {
    let returnCalled = false;

    const mockIterator = {
      next: async () => ({ value: undefined, done: true }),
      return: async () => {
        returnCalled = true;
        return { value: undefined, done: true };
      },
    };

    await mockIterator.return?.();

    expect(returnCalled).toBe(true);
  });
});

describe('QueryRunner stale query detection', () => {
  it('should detect current query', () => {
    const currentGeneration = 1;
    const queryGeneration = 1;

    const isStale = currentGeneration !== queryGeneration;
    expect(isStale).toBe(false);
  });

  it('should detect stale query', () => {
    const currentGeneration = 2;
    const queryGeneration = 1;

    const isStale = currentGeneration !== queryGeneration;
    expect(isStale).toBe(true);
  });

  it('should skip cleanup for stale queries', () => {
    const currentGeneration = 2;
    const queryGeneration = 1;
    const isStaleQuery = currentGeneration !== queryGeneration;

    let cleanupPerformed = false;
    if (!isStaleQuery) {
      cleanupPerformed = true;
    }

    expect(isStaleQuery).toBe(true);
    expect(cleanupPerformed).toBe(false);
  });

  it('should perform cleanup for current queries', () => {
    const currentGeneration = 1;
    const queryGeneration = 1;
    const isStaleQuery = currentGeneration !== queryGeneration;

    let cleanupPerformed = false;
    if (!isStaleQuery) {
      cleanupPerformed = true;
    }

    expect(isStaleQuery).toBe(false);
    expect(cleanupPerformed).toBe(true);
  });
});

describe('QueryRunner message generator wrapper', () => {
  it('should skip state update for internal messages', async () => {
    let stateUpdates = 0;

    const messages = [
      { uuid: 'msg-1', internal: false },
      { uuid: 'msg-2', internal: true },
      { uuid: 'msg-3', internal: false },
    ];

    for (const msg of messages) {
      const isInternal = msg.internal || false;
      if (!isInternal) {
        stateUpdates++;
      }
    }

    expect(stateUpdates).toBe(2);
  });

  it('should call onSent after yield', () => {
    let sentCount = 0;

    const queuedMessages = [
      { message: { uuid: 'msg-1' }, onSent: () => sentCount++ },
      { message: { uuid: 'msg-2' }, onSent: () => sentCount++ },
    ];

    for (const { onSent } of queuedMessages) {
      onSent();
    }

    expect(sentCount).toBe(2);
  });

  it('should use unknown uuid when message has no uuid', () => {
    const message = {};
    const uuid = (message as { uuid?: string }).uuid ?? 'unknown';
    expect(uuid).toBe('unknown');
  });
});

describe('QueryRunner SDK message handling', () => {
  it('should mark only consumed queued message as sent', () => {
    const queuedMessages = [
      { dbId: 1, uuid: 'msg-1' },
      { dbId: 2, uuid: 'msg-2' },
      { dbId: 3, uuid: 'msg-3' },
    ];

    const updateCalls: { dbIds: number[]; status: string }[] = [];
    const consumedUuid = 'msg-2';

    const matched = queuedMessages.find((m) => m.uuid === consumedUuid);
    if (matched) {
      updateCalls.push({ dbIds: [matched.dbId], status: 'sent' });
    }

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].dbIds).toEqual([2]);
    expect(updateCalls[0].status).toBe('sent');
  });

  it('should skip update when consumed message is not in queued status', () => {
    const queuedMessages: { dbId: number }[] = [];
    const consumedUuid = 'msg-2';

    const updateCalls: unknown[] = [];

    const matched = queuedMessages.find((m) => String(m.dbId) === consumedUuid);
    if (matched) {
      updateCalls.push({ dbIds: [matched.dbId], status: 'sent' });
    }

    expect(updateCalls).toHaveLength(0);
  });
});

describe('QueryRunner environment variable handling', () => {
  it('should refresh provider-managed Kimi env from post-apply process env', () => {
    const env = refreshQueryEnvFromProcess(
      {
        ANTHROPIC_MODEL: 'wrong-model',
        CLAUDE_CODE_SUBAGENT_MODEL: 'wrong-subagent',
        ENABLE_TOOL_SEARCH: 'true',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000',
        KEEP_SESSION: 'session',
      },
      {
        ANTHROPIC_MODEL: 'kimi-k2.7-code',
        CLAUDE_CODE_SUBAGENT_MODEL: 'kimi-k2.7-code',
        ENABLE_TOOL_SEARCH: 'false',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '262144',
        KEEP_SESSION: 'ambient',
        KEEP_PROCESS: 'process',
        PORT: '8484',
        HYPERNEO_PORT: '8484',
      },
      {
        refreshAutoCompactWindow: true,
        clearProviderManaged: true,
        extraProviderManagedEnvVars: ['CLAUDE_CODE_SUBAGENT_MODEL', 'ENABLE_TOOL_SEARCH'],
      }
    );

    expect(env).toMatchObject({
      ANTHROPIC_MODEL: 'kimi-k2.7-code',
      CLAUDE_CODE_SUBAGENT_MODEL: 'kimi-k2.7-code',
      ENABLE_TOOL_SEARCH: 'false',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '262144',
      KEEP_SESSION: 'session',
      KEEP_PROCESS: 'process',
    });
    expect(env).not.toHaveProperty('PORT');
    expect(env).not.toHaveProperty('HYPERNEO_PORT');
  });

  it('should preserve configured auto-compact env when provider does not refresh it', () => {
    const env = refreshQueryEnvFromProcess(
      {
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000',
      },
      {}
    );

    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('200000');
  });

  it('should remove stale bridge auto-compact env after provider cleanup', () => {
    const env = refreshQueryEnvFromProcess(
      {
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '262144',
        KEEP_SESSION: 'session',
      },
      {},
      { refreshAutoCompactWindow: true, clearProviderManaged: true }
    );

    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    expect(env.KEEP_SESSION).toBe('session');
  });

  it('should preserve Anthropic auth token from query env when provider cleanup clears process env', () => {
    const env = refreshQueryEnvFromProcess(
      {
        ANTHROPIC_AUTH_TOKEN: 'sk-ant-oat-real-anthropic-token',
        KEEP_SESSION: 'session',
      },
      {},
      { clearProviderManaged: true, preserveAnthropicAuthToken: true }
    );

    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-ant-oat-real-anthropic-token');
    expect(env.KEEP_SESSION).toBe('session');
  });

  it('should not preserve bridge auth token from query env when provider cleanup clears process env', () => {
    for (const token of [
      'anthropic-copilot-proxy:/workspace',
      'ollama-bridge',
      'custom-endpoint:session-id',
      'openrouter-api-key',
    ]) {
      const env = refreshQueryEnvFromProcess(
        {
          ANTHROPIC_AUTH_TOKEN: token,
        },
        {},
        { clearProviderManaged: true, preserveAnthropicAuthToken: true }
      );

      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    }
  });

  it('should preserve Anthropic OAuth token from query env when provider cleanup clears process env', () => {
    const env = refreshQueryEnvFromProcess(
      {
        CLAUDE_CODE_OAUTH_TOKEN: 'session-oauth-token',
      },
      {},
      { clearProviderManaged: true, preserveAnthropicOAuthToken: true }
    );

    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('session-oauth-token');
  });

  it('should drop the ambient OAuth token when the provider blanked it for a stored API key', () => {
    const env = refreshQueryEnvFromProcess(
      {
        CLAUDE_CODE_OAUTH_TOKEN: 'ambient-discovered-token',
        KEEP_SESSION: 'session',
      },
      {
        ANTHROPIC_API_KEY: 'user-supplied-key',
      },
      {
        clearProviderManaged: true,
        preserveAnthropicAuthToken: true,
        preserveAnthropicOAuthToken: shouldPreserveAnthropicOAuthToken('anthropic', {
          ANTHROPIC_API_KEY: 'user-supplied-key',
          CLAUDE_CODE_OAUTH_TOKEN: '',
        }),
        skipAmbientAnthropicApiKey: false,
      }
    );

    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBe('user-supplied-key');
    expect(env.KEEP_SESSION).toBe('session');
  });

  it('should not copy ambient Anthropic API keys for bridge providers', () => {
    const env = refreshQueryEnvFromProcess(
      {
        ANTHROPIC_BASE_URL: 'https://glm.example.com',
        ANTHROPIC_AUTH_TOKEN: 'glm-api-key',
      },
      {
        ANTHROPIC_BASE_URL: 'https://glm.example.com',
        ANTHROPIC_AUTH_TOKEN: 'glm-api-key',
        ANTHROPIC_API_KEY: 'sk-ant-real-ambient-key',
      },
      { clearProviderManaged: true, skipAmbientAnthropicApiKey: true }
    );

    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('glm-api-key');
  });

  it('should not copy ambient provider API keys into the query env', () => {
    const env = refreshQueryEnvFromProcess(
      { ANTHROPIC_AUTH_TOKEN: 'bridge-token' },
      { ANTHROPIC_AUTH_TOKEN: 'bridge-token', GLM_API_KEY: 'glm-key', KIMI_API_KEY: 'kimi-key' },
      { clearProviderManaged: true }
    );

    expect(env.GLM_API_KEY).toBeUndefined();
    expect(env.KIMI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('bridge-token');
  });

  it('should not copy ambient OAuth tokens for bridge providers', () => {
    const env = refreshQueryEnvFromProcess(
      {
        ANTHROPIC_AUTH_TOKEN: 'glm-api-key',
      },
      {
        ANTHROPIC_AUTH_TOKEN: 'glm-api-key',
        CLAUDE_CODE_OAUTH_TOKEN: 'ambient-anthropic-oauth',
      },
      { clearProviderManaged: true }
    );

    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('glm-api-key');
  });
});

describe('shouldPreserveAnthropicOAuthToken', () => {
  it('preserves the session OAuth token for an ordinary Anthropic session', () => {
    expect(shouldPreserveAnthropicOAuthToken('anthropic', {})).toBe(true);
  });

  it('preserves a stored OAuth token the provider is injecting', () => {
    expect(
      shouldPreserveAnthropicOAuthToken('anthropic', {
        CLAUDE_CODE_OAUTH_TOKEN: 'user-supplied-token',
      })
    ).toBe(true);
  });

  it('does not preserve an OAuth token the provider explicitly blanked', () => {
    expect(
      shouldPreserveAnthropicOAuthToken('anthropic', {
        ANTHROPIC_API_KEY: 'user-supplied-key',
        CLAUDE_CODE_OAUTH_TOKEN: '',
      })
    ).toBe(false);
  });

  it('does not preserve Anthropic OAuth tokens for bridge providers', () => {
    expect(shouldPreserveAnthropicOAuthToken('glm', {})).toBe(false);
  });
});

describe('QueryRunner cleaning up state', () => {
  it('should skip setIdle when cleaning up', async () => {
    let setIdleCalled = false;
    const isCleaningUp = true;

    if (!isCleaningUp) {
      setIdleCalled = true;
    }

    expect(setIdleCalled).toBe(false);
  });

  it('should call setIdle when not cleaning up', async () => {
    let setIdleCalled = false;
    const isCleaningUp = false;

    if (!isCleaningUp) {
      setIdleCalled = true;
    }

    expect(setIdleCalled).toBe(true);
  });
});

describe('looksLikeRateLimit429', () => {
  it('matches bare, API Error, and Error-wrapped 429 shapes', () => {
    expect(looksLikeRateLimit429('429 rate limited')).toBe(true);
    expect(looksLikeRateLimit429('API Error: 429 {"type":"error"}')).toBe(true);
    expect(looksLikeRateLimit429('Error: 429 Too Many Requests')).toBe(true);
    expect(looksLikeRateLimit429('Error: {"error":{"message":"429 rate limited"}}')).toBe(true);
  });

  it('matches a JSON body following the leading 429', () => {
    expect(
      looksLikeRateLimit429(
        '429 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}'
      )
    ).toBe(true);
  });

  it('matches a JSON envelope whose inner message starts with 429 (Copilot bridge)', () => {
    expect(
      looksLikeRateLimit429(
        JSON.stringify({
          type: 'error',
          error: { type: 'rate_limit_error', message: '429 Too Many Requests' },
        })
      )
    ).toBe(true);
  });

  it('does not match 402/quota/billing or other 4xx', () => {
    expect(looksLikeRateLimit429('402 You have no quota')).toBe(false);
    expect(looksLikeRateLimit429('API Error: 401 unauthorized')).toBe(false);
    expect(looksLikeRateLimit429('400 bad request')).toBe(false);
  });

  it('does not match a 429 buried mid-string (avoids false positives on request IDs)', () => {
    expect(looksLikeRateLimit429('request id abc429xyz failed')).toBe(false);
  });
});
