import { withSdkTeardownGateway } from '../../../helpers/mock-sdk-teardown-gateway';
import { writeThroughRepo } from '../../../helpers/sdk-message-writes';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import type { McpServerConfig, MessageHub, Session } from '@hyperneo/shared';
import { DEFAULT_GLOBAL_SETTINGS } from '@hyperneo/shared';
import { AgentSession } from '../../../../src/lib/agent/agent-session';
import type { AuthManager } from '../../../../src/lib/auth-manager';
import type { InternalEventBus } from '../../../../src/lib/internal-event-bus';
import type { ProcessSnapshot } from '../../../../src/lib/process-watchdog';
import * as processWatchdog from '../../../../src/lib/process-watchdog';
import { CleanupState, SessionManager } from '../../../../src/lib/session/session-manager';
import type { SettingsManager } from '../../../../src/lib/settings-manager';
import type { Database } from '../../../../src/storage/database';
import type { JobQueueProcessor } from '../../../../src/storage/job-queue-processor';
import type { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { JobQueueRepository as TitleJobRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway';
import { sessionTitleEnqueueWrites } from '../../../../src/storage/repositories/session-title-enqueue-write';
import type { Database as SQLiteDatabase } from '../../../../src/storage/sqlite-compat';
import { createMailboxTestDb } from '../../../helpers/mailbox-test-db';

function markWorkerOperations(session: AgentSession): void {
  const data = session.getSessionData();
  data.config = { ...data.config, workerOperations: true };
}

describe('SessionManager', () => {
  let sessionManager: SessionManager;
  let mockDb: Database;
  let mockMessageHub: MessageHub;
  let mockAuthManager: AuthManager;
  let mockSettingsManager: SettingsManager;
  let mockInternalEventBus: InternalEventBus<any>;
  let mockJobQueue: JobQueueRepository;
  let mockJobProcessor: JobQueueProcessor;
  let config: Record<string, unknown>;
  let eventHandlers: Map<string, (...args: unknown[]) => unknown>;
  let listProcessesSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    eventHandlers = new Map();

    mockDb = {
      gateway: { call: mock(async () => undefined) },
      writeSDKMessage: writeThroughRepo,
      getDataMigrationStatus: mock(() => ({ state: 'complete' })),
      waitForSdkMessageColumns: mock(async () => {}),
      createSession: mock(() => {}),
      updateSession: mock(() => {}),
      deleteSession: mock(() => {}),
      getSession: mock(() => null),
      getGlobalSettings: mock(() => ({
        ...DEFAULT_GLOBAL_SETTINGS,
        settingSources: ['user', 'project', 'local'],
      })),
      listSessions: mock(() => []),
      countHumanSessions: mock(() => 0),
      getGlobalToolsConfig: mock(() => ({
        systemPrompt: {
          claudeCodePreset: { allowed: true, defaultEnabled: true },
        },
        mcpServers: {},
      })),
      saveSDKMessage: mock(() => {}),
      getUserMessages: mock(() => []),
      getSDKMessages: mock(() => ({ messages: [], hasMore: false })),
      getSDKMessageCount: mock(() => 0),
      deleteMessagesAfter: mock(() => 0),
      deleteMessagesAtAndAfter: mock(() => 0),
      getUserMessageByUuid: mock(() => undefined),
      countMessagesAfter: mock(() => 0),
      updateMessage: mock(() => {}),
      saveUserMessage: mock(() => {}),
      getGoalRepo: mock(() => ({
        getGoal: mock(() => null),
        getGoalByShortId: mock(() => null),
      })),
    } as unknown as Database;

    mockMessageHub = {
      event: mock(async () => {}),
      onRequest: mock(() => () => {}),
      query: mock(async () => ({})),
      command: mock(async () => {}),
    } as unknown as MessageHub;

    mockAuthManager = {
      getCurrentApiKey: mock(async () => 'test-api-key'),
      initialize: mock(async () => {}),
      getAuthStatus: mock(async () => ({ isAuthenticated: true })),
    } as unknown as AuthManager;

    mockSettingsManager = {
      getSettings: mock(() => ({})),
      updateSettings: mock(() => {}),
      getGlobalSettings: mock(() => ({
        ...DEFAULT_GLOBAL_SETTINGS,
        settingSources: ['user', 'project', 'local'],
      })),
    } as unknown as SettingsManager;

    mockInternalEventBus = {
      publish: mock(async () => {}),
      publishAsync: mock(() => {}),
      subscribe: mock((event: string, handler: (...args: unknown[]) => unknown, _opts: unknown) => {
        eventHandlers.set(event, handler);
        return () => eventHandlers.delete(event);
      }),
    } as unknown as InternalEventBus<any>;

    mockJobQueue = {
      db: {} as SQLiteDatabase,
      enqueue: mock(() => ({ id: 'job-id', queue: 'session.title_generation' })),
      listJobs: mock(() => []),
    } as unknown as JobQueueRepository;
    bindGateway(mockJobQueue.db, {
      call: async (op, method, input) => {
        expect(op).toBe(sessionTitleEnqueueWrites);
        expect(method).toBe('enqueue');
        return mockJobQueue.enqueue(input);
      },
    } as DbGateway);

    mockJobProcessor = {
      register: mock(() => {}),
      start: mock(() => {}),
      stop: mock(async () => {}),
    } as unknown as JobQueueProcessor;

    config = {
      defaultModel: 'claude-sonnet-4-20250514',
      maxTokens: 8192,
      temperature: 1.0,
      workspaceRoot: '/default/workspace',
      disableWorktrees: true,
    };

    sessionManager = new SessionManager(
      withSdkTeardownGateway(mockDb),
      mockMessageHub,
      mockAuthManager,
      mockSettingsManager,
      mockInternalEventBus,
      config as Parameters<typeof SessionManager>[5],
      mockJobQueue,
      mockJobProcessor,
      undefined,
      undefined
    );
    listProcessesSpy = spyOn(processWatchdog, 'listProcesses').mockResolvedValue([]);
  });

  afterEach(async () => {
    listProcessesSpy?.mockRestore();
    try {
      await sessionManager.cleanup();
    } catch {}
  });

  describe('constructor', () => {
    it('should initialize with clean state', () => {
      expect(sessionManager.getCleanupState()).toBe(CleanupState.IDLE);
    });

    it('should setup event subscriptions', () => {
      expect(mockInternalEventBus.subscribe).toHaveBeenCalledWith(
        'message.persisted',
        expect.any(Function),
        expect.any(Object)
      );
    });

    it('should have no active sessions initially', () => {
      expect(sessionManager.getActiveSessions()).toBe(0);
    });
  });

  it('keeps custom operation registries ahead of lazy daemon defaults', () => {
    const configured = { entries: [], get: () => undefined };
    const custom = { entries: [], get: () => undefined };
    const provider = mock(() => configured);
    sessionManager.setDefaultOperationRegistryProvider(provider);
    expect(provider).not.toHaveBeenCalled();
    expect(sessionManager.getOperationRegistry()).toBe(configured);
    sessionManager.setOperationRegistryProvider(() => custom);
    sessionManager.setDefaultOperationRegistryProvider(() => configured);
    expect(sessionManager.getOperationRegistry()).toBe(custom);
  });

  describe('start', () => {
    it('should register session.title_generation handler on jobProcessor', () => {
      expect(mockJobProcessor.register).not.toHaveBeenCalled();

      sessionManager.start();

      expect(mockJobProcessor.register).toHaveBeenCalledTimes(1);
      expect(mockJobProcessor.register).toHaveBeenCalledWith(
        'session.title_generation',
        expect.any(Function)
      );
    });

    it('should throw if called more than once', () => {
      sessionManager.start();

      expect(() => sessionManager.start()).toThrow('SessionManager.start() called more than once');
    });
  });

  describe('createSession', () => {
    it('should delegate to sessionLifecycle.create', async () => {
      (mockDb.createSession as ReturnType<typeof mock>).mockImplementation((session: Session) => {
        (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(session);
      });

      const sessionId = await sessionManager.createSession({});

      expect(sessionId).toBeDefined();
      expect(typeof sessionId).toBe('string');
    });

    it('should create session with title', async () => {
      (mockDb.createSession as ReturnType<typeof mock>).mockImplementation((session: Session) => {
        (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(session);
      });

      await sessionManager.createSession({ title: 'Test Session' });

      expect(mockDb.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Test Session',
        }),
        expect.anything()
      );
    });

    it('should create session with custom workspace path', async () => {
      (mockDb.createSession as ReturnType<typeof mock>).mockImplementation((session: Session) => {
        (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(session);
      });

      await sessionManager.createSession({ workspacePath: '/custom/path' });

      expect(mockDb.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          workspacePath: '/custom/path',
        }),
        expect.anything()
      );
    });
  });

  describe('getSession', () => {
    it('should return null for non-existent session', () => {
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(null);

      const result = sessionManager.getSession('nonexistent');

      expect(result).toBeNull();
    });

    it('should return cached session', async () => {
      const mockSession: Session = {
        id: 'test-session-id',
        title: 'Test',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      const result = sessionManager.getSession('test-session-id');

      expect(result).not.toBeNull();
    });
  });

  describe('getSessionAsync', () => {
    it('background restoration waits while public admission reports history preparation', async () => {
      (mockDb.getDataMigrationStatus as ReturnType<typeof mock>).mockReturnValue({
        state: 'running',
      });
      let release = () => {};
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      (mockDb.waitForSdkMessageColumns as ReturnType<typeof mock>).mockImplementation(
        (_id: string, wait = true) =>
          wait ? ready : Promise.reject(new Error('Message history is being prepared'))
      );
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(null);
      let settled = false;
      const background = sessionManager.getSessionAsync('pending-history').then((value) => {
        settled = true;
        return value;
      });
      try {
        await expect(sessionManager.getSessionAsync('pending-history', {}, false)).rejects.toThrow(
          'being prepared'
        );
        expect(settled).toBe(false);
        release();
        expect(await background).toBeNull();
      } finally {
        release();
        await background;
      }
    });

    it('should return null for non-existent session', async () => {
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(null);

      const result = await sessionManager.getSessionAsync('nonexistent');

      expect(result).toBeNull();
    });

    it('should return cached session', async () => {
      const mockSession: Session = {
        id: 'test-session-id',
        title: 'Test',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      const result = await sessionManager.getSessionAsync('test-session-id');

      expect(result).not.toBeNull();
    });

    it('provisions a workflow sub-session before returning it', async () => {
      const mockSession: Session = {
        id: 'space:s1:task:t1:exec:e2',
        title: 'Worker',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
        context: { spaceId: 's1', taskId: 't1' },
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock(
          async (
            session: AgentSession,
            options?: { onReplaySettled?: (succeeded: boolean) => void }
          ) => {
            markWorkerOperations(session);
            options?.onReplaySettled?.(true);
          }
        ),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const session = await sessionManager.getSessionAsync(mockSession.id);

      expect(provider.provisionWorkflowSession).toHaveBeenCalledWith(
        session,
        expect.objectContaining({ onReplaySettled: expect.any(Function) })
      );
      expect(session!.getSessionData().config.workerOperations).toBe(true);
    });

    it('shares in-flight workflow provisioning across concurrent restores', async () => {
      const mockSession: Session = {
        id: 'space:s1:task:t1:exec:e3',
        title: 'Worker',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
        context: { spaceId: 's1', taskId: 't1' },
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);
      let releaseProvisioning: (() => void) | undefined;
      let signalProvisioningStarted: (() => void) | undefined;
      const provisioningStarted = new Promise<void>((resolve) => {
        signalProvisioningStarted = resolve;
      });
      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock(
          (session: AgentSession) =>
            new Promise<void>((resolve) => {
              signalProvisioningStarted!();
              releaseProvisioning = () => {
                markWorkerOperations(session);
                resolve();
              };
            })
        ),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const first = sessionManager.getSessionAsync(mockSession.id, { startQuery: false });
      const second = sessionManager.getSessionAsync(mockSession.id, { startQuery: false });
      await provisioningStarted;
      expect(provider.provisionWorkflowSession).toHaveBeenCalledTimes(1);

      releaseProvisioning!();
      await Promise.all([first, second]);
      expect(provider.provisionWorkflowSession).toHaveBeenCalledTimes(1);
    });

    it('forwards startQuery:false to the workflow provisioning provider', async () => {
      const mockSession: Session = {
        id: 'space:s1:task:t1:exec:e4',
        title: 'Worker',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
        context: { spaceId: 's1', taskId: 't1' },
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock(
          async (
            session: AgentSession,
            options?: { onReplaySettled?: (succeeded: boolean) => void }
          ) => {
            markWorkerOperations(session);
            options?.onReplaySettled?.(true);
          }
        ),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const session = await sessionManager.getSessionAsync(mockSession.id, { startQuery: false });

      expect(provider.provisionWorkflowSession).toHaveBeenCalledWith(
        session,
        expect.objectContaining({ startQuery: false })
      );
      expect(session!.getSessionData().config.workerOperations).toBe(true);
    });

    it('forwards replayPendingMessages:false to the workflow provisioning provider', async () => {
      const mockSession: Session = {
        id: 'space:s1:task:t1:exec:e8',
        title: 'Worker',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
        context: { spaceId: 's1', taskId: 't1' },
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock(
          async (
            session: AgentSession,
            options?: { onReplaySettled?: (succeeded: boolean) => void }
          ) => {
            markWorkerOperations(session);
            options?.onReplaySettled?.(true);
          }
        ),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const session = await sessionManager.getSessionAsync(mockSession.id, {
        replayPendingMessages: false,
      });

      expect(provider.provisionWorkflowSession).toHaveBeenCalledWith(
        session,
        expect.objectContaining({ replayPendingMessages: false })
      );
      expect(session!.getSessionData().config.workerOperations).toBe(true);
    });

    const makeWorkerFake = (id: string) => {
      const data: Session = {
        id,
        title: 'Worker',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
        context: { spaceId: 's1', taskId: 't1' },
      };
      return {
        setOperationRegistryProvider: mock(() => {}),
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        getSessionData: mock(() => data),
        mergeRuntimeMcpServers: mock((additional: Record<string, McpServerConfig>) => {
          data.config = {
            ...data.config,
            mcpServers: { ...(data.config.mcpServers ?? {}), ...additional },
          };
        }),
        isQueryActiveOrStarting: mock(() => true),
        updateMetadata: mock((updates: Record<string, unknown>) => {
          if (typeof updates.status === 'string') data.status = updates.status;
        }),
        cleanup: mock(async () => {}),
      } as unknown as AgentSession;
    };

    it('reconciles suppressed replay when a later default lookup requests it', async () => {
      const sessionId = 'space:s1:task:t1:exec:e11';
      const worker = makeWorkerFake(sessionId);
      sessionManager.registerSession(worker);

      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock(
          async (
            session: AgentSession,
            options?: { onReplaySettled?: (succeeded: boolean) => void }
          ) => {
            markWorkerOperations(session);
            options?.onReplaySettled?.(true);
          }
        ),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      await sessionManager.getSessionAsync(sessionId, { replayPendingMessages: false });
      await sessionManager.getSessionAsync(sessionId, {});
      await sessionManager.getSessionAsync(sessionId, {});

      expect(provider.provisionWorkflowSession).toHaveBeenCalledTimes(2);
    });

    it('resolves message persistence without starting restored workflow queries', async () => {
      const sessionId = 'space:s1:task:t1:exec:e21';
      const worker = makeWorkerFake(sessionId);
      sessionManager.registerSession(worker);

      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock(
          async (
            session: AgentSession,
            options?: { onReplaySettled?: (succeeded: boolean) => void }
          ) => {
            markWorkerOperations(session);
            options?.onReplaySettled?.(true);
          }
        ),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const resolve = (
        sessionManager as unknown as {
          getSessionForMessagePersistence: (id: string) => Promise<AgentSession | null>;
        }
      ).getSessionForMessagePersistence.bind(sessionManager);
      const session = await resolve(sessionId);

      expect(session).toBe(worker);
      expect(provider.provisionWorkflowSession).toHaveBeenCalledWith(
        worker,
        expect.objectContaining({ startQuery: false, replayPendingMessages: false })
      );
    });

    it('retries replay when workflow provisioning reports failure', async () => {
      const sessionId = 'space:s1:task:t1:exec:e12';
      const worker = makeWorkerFake(sessionId);
      sessionManager.registerSession(worker);
      let replayAttempts = 0;

      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock(
          async (
            session: AgentSession,
            options?: { onReplaySettled?: (succeeded: boolean) => void }
          ) => {
            markWorkerOperations(session);
            replayAttempts += 1;
            options?.onReplaySettled?.(replayAttempts > 1);
          }
        ),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      await sessionManager.getSessionAsync(sessionId);
      await sessionManager.getSessionAsync(sessionId);
      await sessionManager.getSessionAsync(sessionId);

      expect(provider.provisionWorkflowSession).toHaveBeenCalledTimes(2);
    });

    it('re-requests startup when the provider attaches MCPs without starting', async () => {
      const mockSession: Session = {
        id: 'space:s1:task:t1:post-approval:coder',
        title: 'Worker',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
        context: { spaceId: 's1', taskId: 't1' },
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock(
          async (
            session: AgentSession,
            options?: { onReplaySettled?: (succeeded: boolean) => void }
          ) => {
            markWorkerOperations(session);
            options?.onReplaySettled?.(true);
          }
        ),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const session = await sessionManager.getSessionAsync(mockSession.id, {
        startQuery: false,
      });
      session!.getSessionData() as { isQueryActiveOrStarting?: unknown } & Record<string, unknown>;
      (session as unknown as { isQueryActiveOrStarting: () => boolean }).isQueryActiveOrStarting =
        () => false;

      await sessionManager.getSessionAsync(mockSession.id, {});
      await sessionManager.getSessionAsync(mockSession.id, {});

      expect(provider.provisionWorkflowSession).toHaveBeenCalledTimes(3);
    });

    it('upgrades a no-start provisioning when a later default lookup requests startup', async () => {
      const mockSession: Session = {
        id: 'space:s1:task:t1:exec:e10',
        title: 'Worker',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
        context: { spaceId: 's1', taskId: 't1' },
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock(
          async (
            session: AgentSession,
            options?: { onReplaySettled?: (succeeded: boolean) => void }
          ) => {
            markWorkerOperations(session);
            options?.onReplaySettled?.(true);
          }
        ),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      await sessionManager.getSessionAsync(mockSession.id, { startQuery: false });
      await sessionManager.getSessionAsync(mockSession.id, {});

      expect(provider.provisionWorkflowSession).toHaveBeenCalledTimes(2);
      expect(provider.provisionWorkflowSession).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.objectContaining({ onReplaySettled: expect.any(Function) })
      );
    });

    it('provisions the replacement instance when a reset swaps it during in-flight provisioning', async () => {
      const sessionId = 'space:s1:task:t1:exec:e5';
      const instanceA = makeWorkerFake(sessionId);
      const instanceB = makeWorkerFake(sessionId);
      sessionManager.registerSession(instanceA);

      let releaseProvisioning: (() => void) | undefined;
      let signalProvisioningStarted: (() => void) | undefined;
      const provisioningStarted = new Promise<void>((resolve) => {
        signalProvisioningStarted = resolve;
      });
      let awaitingFirstCall = true;
      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock(
          (session: AgentSession) =>
            new Promise<void>((resolve) => {
              if (awaitingFirstCall) {
                awaitingFirstCall = false;
                signalProvisioningStarted!();
                releaseProvisioning = resolve;
                return;
              }
              markWorkerOperations(session);
              resolve();
            })
        ),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const first = sessionManager.getSessionAsync(sessionId);
      await provisioningStarted;
      sessionManager.registerSession(instanceB);
      const second = sessionManager.getSessionAsync(sessionId);

      releaseProvisioning!();
      const [firstSession, secondSession] = await Promise.all([first, second]);

      expect(secondSession).toBe(instanceB);
      expect(provider.provisionWorkflowSession).toHaveBeenNthCalledWith(
        2,
        instanceB,
        expect.objectContaining({ onReplaySettled: expect.any(Function) })
      );
      expect(instanceB.getSessionData().config.workerOperations).toBe(true);
      expect(firstSession).toBe(instanceB);
    });

    it('holds the control barrier until replacement provisioning settles', async () => {
      const sessionId = 'space:s1:task:t1:exec:e15';
      const instanceA = makeWorkerFake(sessionId);
      const instanceB = makeWorkerFake(sessionId);
      sessionManager.registerSession(instanceA);

      let signalFirstStarted: () => void = () => {};
      const firstStarted = new Promise<void>((resolve) => {
        signalFirstStarted = resolve;
      });
      let releaseFirst: () => void = () => {};
      let releaseSecond: () => void = () => {};
      let providerCalls = 0;
      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock(
          (session: AgentSession, options?: { onReplaySettled?: (succeeded: boolean) => void }) =>
            new Promise<void>((resolve) => {
              providerCalls += 1;
              if (providerCalls === 1) {
                signalFirstStarted();
                releaseFirst = resolve;
                return;
              }
              markWorkerOperations(session);
              options?.onReplaySettled?.(true);
              if (providerCalls === 2) {
                releaseSecond = resolve;
                return;
              }
              resolve();
            })
        ),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const first = sessionManager.getSessionAsync(sessionId);
      await firstStarted;
      const control = sessionManager.getSessionForControl(sessionId);
      sessionManager.registerSession(instanceB);
      const second = sessionManager.getSessionAsync(sessionId);
      releaseFirst();

      const winner = await Promise.race([
        control.then((session) => ({ session })),
        new Promise<{ timeout: true }>((resolve) => {
          setTimeout(() => resolve({ timeout: true }), 20);
        }),
      ]);
      expect(winner).toEqual({ timeout: true });

      releaseSecond();
      await expect(control).resolves.toBe(instanceB);
      const [firstSession, secondSession] = await Promise.all([first, second]);
      expect(firstSession).toBe(instanceB);
      expect(secondSession).toBe(instanceB);
      expect(provider.provisionWorkflowSession).toHaveBeenCalledTimes(2);
    });

    it('provisions the cache-current instance when the requested instance is displaced mid-await', async () => {
      const sessionId = 'space:s1:task:t1:exec:e6';
      const instanceA = makeWorkerFake(sessionId);
      const instanceB = makeWorkerFake(sessionId);
      const instanceC = makeWorkerFake(sessionId);
      sessionManager.registerSession(instanceA);

      let releaseProvisioning: (() => void) | undefined;
      let signalProvisioningStarted: (() => void) | undefined;
      const provisioningStarted = new Promise<void>((resolve) => {
        signalProvisioningStarted = resolve;
      });
      let awaitingFirstCall = true;
      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock(
          (session: AgentSession) =>
            new Promise<void>((resolve) => {
              if (awaitingFirstCall) {
                awaitingFirstCall = false;
                signalProvisioningStarted!();
                releaseProvisioning = resolve;
                return;
              }
              markWorkerOperations(session);
              resolve();
            })
        ),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const first = sessionManager.getSessionAsync(sessionId);
      await provisioningStarted;
      sessionManager.registerSession(instanceB);
      const second = sessionManager.getSessionAsync(sessionId);
      sessionManager.registerSession(instanceC);

      releaseProvisioning!();
      await Promise.all([first, second]);

      expect(provider.provisionWorkflowSession).toHaveBeenNthCalledWith(
        2,
        instanceC,
        expect.objectContaining({ onReplaySettled: expect.any(Function) })
      );
      expect(instanceC.getSessionData().config.workerOperations).toBe(true);
      expect(instanceB.getSessionData().config.workerOperations).toBeUndefined();
    });

    it('marks a displaced in-flight provisioning owner archived before awaiting it', async () => {
      const sessionId = 'space:s1:task:t1:exec:e9';
      const instanceA = makeWorkerFake(sessionId);
      const instanceB = makeWorkerFake(sessionId);
      sessionManager.registerSession(instanceA);
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
        id: sessionId,
        title: 'Worker',
        workspacePath: '/nonexistent-archive-probe',
        status: 'active',
        config: {},
        metadata: {},
      });

      let releaseFirstCall: (() => void) | undefined;
      let signalProvisioningStarted: (() => void) | undefined;
      const provisioningStarted = new Promise<void>((resolve) => {
        signalProvisioningStarted = resolve;
      });
      let providerCalls = 0;
      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock((session: AgentSession) => {
          providerCalls += 1;
          if (providerCalls === 1) {
            return new Promise<void>((resolve) => {
              signalProvisioningStarted!();
              releaseFirstCall = resolve;
            });
          }
          markWorkerOperations(session);
          return Promise.resolve();
        }),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const lookup = sessionManager.getSessionAsync(sessionId);
      await provisioningStarted;
      sessionManager.registerSession(instanceB);

      const archive = sessionManager.archiveSessionResources(sessionId, 'ui_session_archive');
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(instanceA.getSessionData().status).toBe('archived');
      expect(instanceB.getSessionData().status).toBe('archived');
      expect(mockDb.updateSession).toHaveBeenCalledWith(sessionId, { status: 'archived' });

      releaseFirstCall!();
      await lookup.catch(() => {});
      await archive;
    });

    it('returns the cache-current instance when a reset swaps it during its own provisioning', async () => {
      const sessionId = 'space:s1:task:t1:exec:e7';
      const instanceA = makeWorkerFake(sessionId);
      const instanceB = makeWorkerFake(sessionId);
      sessionManager.registerSession(instanceA);

      let releaseFirstCall: (() => void) | undefined;
      let signalProvisioningStarted: (() => void) | undefined;
      const provisioningStarted = new Promise<void>((resolve) => {
        signalProvisioningStarted = resolve;
      });
      let providerCalls = 0;
      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock((session: AgentSession) => {
          providerCalls += 1;
          if (providerCalls === 1) {
            return new Promise<void>((resolve) => {
              signalProvisioningStarted!();
              releaseFirstCall = () => {
                markWorkerOperations(session);
                resolve();
              };
            });
          }
          markWorkerOperations(session);
          return Promise.resolve();
        }),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const lookup = sessionManager.getSessionAsync(sessionId);
      await provisioningStarted;
      sessionManager.registerSession(instanceB);

      releaseFirstCall!();
      const result = await lookup;

      expect(result).toBe(instanceB);
      expect(provider.provisionWorkflowSession).toHaveBeenNthCalledWith(
        1,
        instanceA,
        expect.objectContaining({ onReplaySettled: expect.any(Function) })
      );
      expect(provider.provisionWorkflowSession).toHaveBeenNthCalledWith(
        2,
        instanceB,
        expect.objectContaining({ onReplaySettled: expect.any(Function) })
      );
      expect(instanceB.getSessionData().config.workerOperations).toBe(true);
    });
  });

  describe('setSpaceRuntimeMcpProvider (Space member self-heal wiring)', () => {
    it('wires onMissingMemberSpaceMcpServers on every constructed session when a provider is set', () => {
      const mockSession: Session = {
        id: 'test-session-id',
        title: 'Test',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      const provider = { reattachMemberSpaceTools: mock(async () => {}) };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const session = sessionManager.getSession('test-session-id');

      expect(session).not.toBeNull();
      expect(typeof session!.onMissingMemberSpaceMcpServers).toBe('function');
    });

    it('wired callback delegates to provider.reattachMemberSpaceTools(sessionId)', async () => {
      const mockSession: Session = {
        id: 'member-session-1',
        title: 'Member',
        workspacePath: '/ops',
        status: 'active',
        config: {},
        metadata: {},
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      const provider = { reattachMemberSpaceTools: mock(async () => {}) };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const session = sessionManager.getSession('member-session-1');
      await session!.onMissingMemberSpaceMcpServers!('member-session-1', ['space-actions']);

      expect(provider.reattachMemberSpaceTools).toHaveBeenCalledTimes(1);
      expect(provider.reattachMemberSpaceTools).toHaveBeenCalledWith('member-session-1');
    });

    it('leaves onMissingMemberSpaceMcpServers undefined when no provider is set', () => {
      const mockSession: Session = {
        id: 'no-provider-session',
        title: 'NoProvider',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      const session = sessionManager.getSession('no-provider-session');

      expect(session).not.toBeNull();
      expect(session!.onMissingMemberSpaceMcpServers).toBeUndefined();
    });

    it('wires onMissingWorkflowMcpServers on constructed sessions when the provider implements it', async () => {
      const mockSession: Session = {
        id: 'space:s1:task:t1:exec:e1',
        title: 'Worker',
        workspacePath: '/ops',
        status: 'active',
        config: {},
        metadata: {},
        context: { spaceId: 's1', taskId: 't1' },
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        reattachWorkflowMcpServers: mock(async () => {}),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const session = sessionManager.getSession('space:s1:task:t1:exec:e1');

      expect(session).not.toBeNull();
      expect(typeof session!.onMissingWorkflowMcpServers).toBe('function');
      await session!.onMissingWorkflowMcpServers!(session!, ['space-actions']);

      expect(provider.reattachWorkflowMcpServers).toHaveBeenCalledTimes(1);
      expect(provider.reattachWorkflowMcpServers).toHaveBeenCalledWith(session, ['space-actions']);
    });

    it('leaves onMissingWorkflowMcpServers undefined when the provider does not implement it', () => {
      const mockSession: Session = {
        id: 'space:s2:task:t2:exec:e2',
        title: 'Worker',
        workspacePath: '/ops',
        status: 'active',
        config: {},
        metadata: {},
        context: { spaceId: 's2', taskId: 't2' },
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      const provider = { reattachMemberSpaceTools: mock(async () => {}) };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const session = sessionManager.getSession('space:s2:task:t2:exec:e2');

      expect(session).not.toBeNull();
      expect(session!.onMissingWorkflowMcpServers).toBeUndefined();
    });
  });

  describe('registerSession / unregisterSession', () => {
    it('control loading a Space worker with queued input does not provision or replay', async () => {
      const row = AgentSession.createSessionFromInit(
        {
          sessionId: 'direct:prepared',
          workspacePath: '/test',
          type: 'worker',
          context: { spaceId: 'space', taskId: 'task' },
        },
        'test-model'
      );
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(row);
      (mockDb.getUserMessages as ReturnType<typeof mock>).mockReturnValue([
        { id: 'queued', text: 'pending work', sendStatus: 'pending' },
      ]);
      const provision = mock(async () => {});
      sessionManager.setSpaceRuntimeMcpProvider({
        reattachMemberSpaceTools: provision,
        provisionWorkflowSession: provision,
      });
      const replay = spyOn(
        AgentSession.prototype,
        'replayPendingMessagesForImmediateMode'
      ).mockResolvedValue(false);
      const start = spyOn(AgentSession.prototype, 'startStreamingQuery').mockResolvedValue(
        undefined
      );
      try {
        const loaded = await sessionManager.getSessionForControl(row.id);
        await Promise.resolve();
        expect(loaded).toBeInstanceOf(AgentSession);
        expect(provision).not.toHaveBeenCalled();
        expect(replay).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
        await loaded!.cleanup();
        await sessionManager.unregisterSession(row.id, loaded!);
      } finally {
        replay.mockRestore();
        start.mockRestore();
      }
    });

    it('expected-object removal preserves a replacement registered while root preservation awaits', async () => {
      const make = () =>
        ({
          getSessionData: () => ({ id: 'direct:prepared' }),
          setOperationRegistryProvider: mock(() => {}),
          ensureOperationRegistryProvider: mock(() => {}),
          setCallerScopeResolver: mock(() => {}),
          setSpaceScopeResolver: mock(() => {}),
        }) as unknown as AgentSession;
      const original = make();
      const replacement = make();
      let release!: () => void;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const preserve = spyOn(
        sessionManager as unknown as { preserveRootPids: (session: AgentSession) => Promise<void> },
        'preserveRootPids'
      ).mockImplementation(async () => {
        entered();
        await pending;
      });
      try {
        sessionManager.registerSession(original);
        const removal = sessionManager.unregisterSession('direct:prepared', original);
        await started;
        sessionManager.registerSession(replacement);
        release();
        await removal;
        expect(sessionManager.getCachedSession('direct:prepared')).toBe(replacement);
      } finally {
        preserve.mockRestore();
      }
    });

    it('registerSession makes session retrievable via getSessionAsync', async () => {
      const mockSession: Session = {
        id: 'room:1:task:2:abc',
        title: 'Room Session',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
      };
      const fakeAgentSession = {
        setOperationRegistryProvider: mock(() => {}),
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        getSessionData: mock(() => mockSession),
        cleanup: mock(async () => {}),
      } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;

      sessionManager.registerSession(fakeAgentSession);

      const result = await sessionManager.getSessionAsync('room:1:task:2:abc');
      expect(result).toBe(fakeAgentSession);
      expect(mockDb.getSession).not.toHaveBeenCalled();
    });

    it('registerSession stamps the deferred-replay suppressor when installed', async () => {
      const mockSession: Session = {
        id: 'room:1:task:2:suppress',
        title: 'Room Session',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
      };
      const fakeAgentSession = {
        setOperationRegistryProvider: mock(() => {}),
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        getSessionData: mock(() => mockSession),
        cleanup: mock(async () => {}),
      } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;
      const suppressor = mock(() => {});
      sessionManager.setMailboxDeferredReplaySuppressor(suppressor);

      sessionManager.registerSession(fakeAgentSession);

      fakeAgentSession.suppressDeferredReplay?.('room:1:task:2:suppress');
      expect(suppressor).toHaveBeenCalledWith('room:1:task:2:suppress');
    });

    it('setMailboxDeferredReplaySuppressor retrofits already-cached sessions', async () => {
      const mockSession: Session = {
        id: 'room:1:task:2:retrofit',
        title: 'Room Session',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
      };
      const fakeAgentSession = {
        setOperationRegistryProvider: mock(() => {}),
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        getSessionData: mock(() => mockSession),
        cleanup: mock(async () => {}),
      } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;
      sessionManager.registerSession(fakeAgentSession);

      const suppressor = mock(() => {});
      sessionManager.setMailboxDeferredReplaySuppressor(suppressor);

      fakeAgentSession.suppressDeferredReplay?.('room:1:task:2:retrofit');
      expect(suppressor).toHaveBeenCalledWith('room:1:task:2:retrofit');
    });

    it('unregisterSession removes session from cache', async () => {
      const mockSession: Session = {
        id: 'room:1:task:2:xyz',
        title: 'Room Session',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
      };
      const fakeAgentSession = {
        setOperationRegistryProvider: mock(() => {}),
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        getSessionData: mock(() => mockSession),
        cleanup: mock(async () => {}),
        getTrackedAgentRootPidsSplit: mock(() => ({ live: [], exited: [] })),
        getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
      } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;

      sessionManager.registerSession(fakeAgentSession);
      await sessionManager.unregisterSession('room:1:task:2:xyz');

      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(null);
      const result = await sessionManager.getSessionAsync('room:1:task:2:xyz');
      expect(result).toBeNull();
    });

    it('unregisterSession preserves live and exited root PIDs for watchdog', async () => {
      const mockSession: Session = {
        id: 'room:1:task:2:abc',
        title: 'Room Session',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
      };
      const fakeAgentSession = {
        setOperationRegistryProvider: mock(() => {}),
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        getSessionData: mock(() => mockSession),
        cleanup: mock(async () => {}),
        getTrackedAgentRootPidsSplit: mock(() => ({
          live: [7000],
          exited: [7001],
        })),
        getExitedRootPidTimestamps: mock(() => {
          const m = new Map<number, number>();
          m.set(7001, Date.now() - 5 * 60 * 1000);
          return m;
        }),
      } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;

      sessionManager.registerSession(fakeAgentSession);
      listProcessesSpy.mockResolvedValue([
        { pid: 7000, ppid: 1, pgid: 7000, elapsedSeconds: 60, command: 'live-root' },
      ]);
      await sessionManager.unregisterSession('room:1:task:2:abc');

      const fakeSnapshot = [
        { pid: 7000, ppid: 1, pgid: 7000, elapsedSeconds: 60, command: 'live-root' },
      ];
      const split = sessionManager.getTrackedAgentRootPidsSplit(fakeSnapshot);
      expect(split.live).toContain(7000);
      expect(split.exited).toContain(7001);
    });
  });

  describe('listSessions', () => {
    it('should return list from database', () => {
      const mockSessions: Session[] = [
        {
          id: '1',
          title: 'Session 1',
          workspacePath: '/1',
          status: 'active',
          config: {},
          metadata: {},
        },
        {
          id: '2',
          title: 'Session 2',
          workspacePath: '/2',
          status: 'active',
          config: {},
          metadata: {},
        },
      ];
      (mockDb.listSessions as ReturnType<typeof mock>).mockReturnValue(mockSessions);

      const result = sessionManager.listSessions();

      expect(result).toEqual(mockSessions);
      expect(mockDb.listSessions).toHaveBeenCalled();
    });

    it('should return empty array when no sessions', () => {
      (mockDb.listSessions as ReturnType<typeof mock>).mockReturnValue([]);

      const result = sessionManager.listSessions();

      expect(result).toEqual([]);
    });
  });

  describe('updateSession', () => {
    it('should delegate to sessionLifecycle.update', async () => {
      await sessionManager.updateSession('test-id', { title: 'Updated' });

      expect(mockDb.updateSession).toHaveBeenCalledWith('test-id', { title: 'Updated' });
    });

    it('should emit session.updated event', async () => {
      await sessionManager.updateSession('test-id', { title: 'Updated' });

      expect(mockInternalEventBus.publish).toHaveBeenCalledWith(
        'session.updated',
        expect.objectContaining({
          sessionId: 'test-id',
        })
      );
    });
  });

  describe('deleteSessionResources (UI-only: session.delete RPC)', () => {
    it('should delete the DB row when called with the ui_session_delete trigger', async () => {
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
        id: 'test-id',
        workspacePath: '/test',
      });

      await sessionManager.deleteSessionResources('test-id', 'ui_session_delete');

      expect(mockDb.deleteSession).toHaveBeenCalledWith('test-id');
    });
  });

  describe('archiveSessionResources (UI-only: session.archive + task.archive RPCs)', () => {
    it('archives the session when the OXAP hub cannot detach it', async () => {
      const session = { id: 'archive-id', status: 'active', config: {} } as Session;
      const detach = mock(async () => {
        throw new Error('OXAP close timed out');
      });
      sessionManager.registerSession({
        getSessionData: () => session,
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        cleanup: mock(async () => {}),
        updateMetadata: mock(async () => {}),
        oxap: { detach },
      } as unknown as AgentSession);
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(session);

      await sessionManager.archiveSessionResources(session.id, 'ui_session_archive');

      expect(detach).toHaveBeenCalledTimes(1);
      expect(mockDb.updateSession).toHaveBeenCalledWith(
        session.id,
        expect.objectContaining({ status: 'archived' })
      );
    });

    it('should NOT delete the DB row when archiving (preserves conversation history)', async () => {
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
        id: 'archive-id',
        workspacePath: '/test',
      });

      await sessionManager.archiveSessionResources('archive-id', 'ui_session_archive');

      expect(mockDb.deleteSession).not.toHaveBeenCalled();
    });
  });

  describe('interruptInMemorySession (non-UI lifecycle callers)', () => {
    it('should NOT delete the DB row — only stops the in-memory SDK subprocess', async () => {
      await sessionManager.interruptInMemorySession('ephemeral-id');

      expect(mockDb.deleteSession).not.toHaveBeenCalled();
    });

    it('interrupts only cached provider sessions without clearing resume state', async () => {
      const cachedSession = {
        id: 'cached-glm-preserved',
        config: { provider: 'glm' },
        sdkSessionId: 'stored-sdk-session',
      } as Session;
      const cachedAgent = {
        setOperationRegistryProvider: mock(() => {}),
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        getSessionData: mock(() => cachedSession),
        cleanup: mock(async () => {}),
        getTrackedAgentRootPidsSplit: mock(() => ({ live: [], exited: [] })),
        getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
      } as unknown as AgentSession;
      sessionManager.registerSession(cachedAgent);

      await sessionManager.interruptCachedProviderSessions('glm');

      expect(cachedAgent.cleanup).toHaveBeenCalledTimes(1);
      expect(sessionManager.getCachedSession('cached-glm-preserved')).toBeNull();
      expect(cachedSession.sdkSessionId).toBe('stored-sdk-session');
      expect(mockDb.updateSession).not.toHaveBeenCalled();
    });

    it('interrupts persisted and cached provider sessions while preserving resume state', async () => {
      const persisted = {
        id: 'persisted-glm',
        config: { provider: 'glm' },
        sdkSessionId: 'stored-sdk-session',
        metadata: { totalTokens: 12000, preserved: true },
      } as Session;
      (mockDb.listSessions as ReturnType<typeof mock>).mockReturnValue([
        persisted,
        { id: 'anthropic', config: { provider: 'anthropic' } } as Session,
      ]);
      const cachedSession = {
        id: 'cached-glm',
        config: { provider: 'glm' },
      } as Session;
      const cachedAgent = {
        setOperationRegistryProvider: mock(() => {}),
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        getSessionData: mock(() => cachedSession),
        cleanup: mock(async () => {}),
        getTrackedAgentRootPidsSplit: mock(() => ({ live: [], exited: [] })),
        getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
      } as unknown as AgentSession;
      sessionManager.registerSession(cachedAgent);

      await sessionManager.interruptProviderSessions('glm');

      expect(mockDb.updateSession).not.toHaveBeenCalled();
      expect(persisted.sdkSessionId).toBe('stored-sdk-session');
      expect(persisted.metadata).toEqual({ totalTokens: 12000, preserved: true });
      expect(cachedAgent.cleanup).toHaveBeenCalledTimes(1);
      expect(sessionManager.getCachedSession('cached-glm')).toBeNull();
    });

    it('interrupts only the given provider session ids', async () => {
      const persisted = {
        id: 'persisted-glm',
        config: { provider: 'glm' },
        sdkSessionId: 'stored-sdk-session',
        metadata: { totalTokens: 9000, preserved: true },
      } as Session;
      (mockDb.listSessions as ReturnType<typeof mock>).mockReturnValue([
        persisted,
        { id: 'anthropic', config: { provider: 'anthropic' } } as Session,
      ]);
      const cachedSession = {
        id: 'cached-glm',
        config: { provider: 'glm' },
        sdkSessionId: 'stored-sdk-session',
      } as Session;
      const cachedAgent = {
        setOperationRegistryProvider: mock(() => {}),
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        getSessionData: mock(() => cachedSession),
        cleanup: mock(async () => {}),
        getTrackedAgentRootPidsSplit: mock(() => ({ live: [], exited: [] })),
        getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
      } as unknown as AgentSession;
      sessionManager.registerSession(cachedAgent);

      const selectedAgent = {
        ...cachedAgent,
        getSessionData: mock(() => persisted),
        cleanup: mock(async () => {}),
      } as unknown as AgentSession;
      sessionManager.registerSession(selectedAgent);

      await sessionManager.interruptProviderSessionsById(['persisted-glm']);

      expect(mockDb.updateSession).not.toHaveBeenCalled();
      expect(selectedAgent.cleanup).toHaveBeenCalledTimes(1);
      expect(sessionManager.getCachedSession('persisted-glm')).toBeNull();
      expect(persisted.sdkSessionId).toBe('stored-sdk-session');
      expect(persisted.metadata).toEqual({ totalTokens: 9000, preserved: true });
      expect(cachedAgent.cleanup).not.toHaveBeenCalled();
      expect(sessionManager.getCachedSession('cached-glm')).not.toBeNull();
      expect(cachedSession.sdkSessionId).toBe('stored-sdk-session');
    });

    it('preserves exited root PIDs after cache eviction for watchdog ownership', async () => {
      const mockSession: Session = {
        id: 'session-with-pids',
        title: 'PID Session',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
      };

      const getSplit = mock(() => ({
        live: [5000],
        exited: [5001, 5002],
      }));
      const fakeAgentSession = {
        setOperationRegistryProvider: mock(() => {}),
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        getSessionData: mock(() => mockSession),
        cleanup: mock(async () => {
          getSplit.mockImplementation(() => ({
            live: [],
            exited: [5000, 5001, 5002],
          }));
        }),
        getTrackedAgentRootPidsSplit: getSplit,
        getExitedRootPidTimestamps: mock(() => {
          const m = new Map<number, number>();
          m.set(5001, Date.now() - 3 * 60 * 1000);
          m.set(5002, Date.now() - 7 * 60 * 1000);
          m.set(5000, Date.now() - 1 * 60 * 1000);
          return m;
        }),
      } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;

      sessionManager.registerSession(fakeAgentSession);

      const beforeInterrupt = sessionManager.getTrackedAgentRootPidsSplit();
      expect(beforeInterrupt.live).toContain(5000);
      expect(beforeInterrupt.exited).toContain(5001);

      await sessionManager.interruptInMemorySession('session-with-pids');

      const afterInterrupt = sessionManager.getTrackedAgentRootPidsSplit();
      expect(afterInterrupt.live).not.toContain(5000);
      expect(afterInterrupt.exited).toContain(5000);
      expect(afterInterrupt.exited).toContain(5001);
      expect(afterInterrupt.exited).toContain(5002);
    });

    it('evicted live root still present in snapshot is tracked as live', async () => {
      const mockSession: Session = {
        id: 'session-evicted-live',
        title: 'Evicted Live',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: {},
      };

      const getSplit = mock(() => ({
        live: [8000],
        exited: [],
      }));
      const fakeAgentSession = {
        setOperationRegistryProvider: mock(() => {}),
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        getSessionData: mock(() => mockSession),
        cleanup: mock(async () => {
          getSplit.mockImplementation(() => ({
            live: [8000],
            exited: [],
          }));
        }),
        getTrackedAgentRootPidsSplit: getSplit,
        getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
      } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;

      sessionManager.registerSession(fakeAgentSession);
      listProcessesSpy.mockResolvedValue([
        { pid: 8000, ppid: 1, pgid: 8000, elapsedSeconds: 60, command: 'live-root' },
      ]);
      await sessionManager.interruptInMemorySession('session-evicted-live');

      const fakeSnapshot = [
        { pid: 8000, ppid: 1, pgid: 8000, elapsedSeconds: 60, command: 'live-root' },
      ];
      const split = sessionManager.getTrackedAgentRootPidsSplit(fakeSnapshot);
      expect(split.live).toContain(8000);
      expect(split.exited).not.toContain(8000);
    });
  });

  it('promotes evicted live root to exited when the process leaves the process table', async () => {
    const mockSession: Session = {
      id: 'session-promote-live',
      title: 'Promote Live',
      workspacePath: '/test',
      status: 'active',
      config: {},
      metadata: {},
    };

    const getSplit = mock(() => ({
      live: [9001],
      exited: [],
    }));
    const fakeAgentSession = {
      setOperationRegistryProvider: mock(() => {}),
      ensureOperationRegistryProvider: mock(() => {}),
      setCallerScopeResolver: mock(() => {}),
      setSpaceScopeResolver: mock(() => {}),
      getSessionData: mock(() => mockSession),
      cleanup: mock(async () => {
        getSplit.mockImplementation(() => ({
          live: [9001],
          exited: [],
        }));
      }),
      getTrackedAgentRootPidsSplit: getSplit,
      getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
    } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;

    sessionManager.registerSession(fakeAgentSession);
    listProcessesSpy.mockResolvedValue([
      { pid: 9001, ppid: 1, pgid: 9001, elapsedSeconds: 60, command: 'live-root' },
    ]);
    await sessionManager.interruptInMemorySession('session-promote-live');

    const fakeSnapshot = [
      { pid: 9001, ppid: 1, pgid: 9001, elapsedSeconds: 60, command: 'live-root' },
    ];
    const before = sessionManager.getTrackedAgentRootPidsSplit(fakeSnapshot);
    expect(before.live).toContain(9001);
    expect(before.exited).not.toContain(9001);

    const otherSnapshot = [{ pid: 1, ppid: 0, pgid: 1, elapsedSeconds: 100, command: 'init' }];
    const after = sessionManager.getTrackedAgentRootPidsSplit(otherSnapshot);
    expect(after.live).not.toContain(9001);
    expect(after.exited).toContain(9001);
  });

  it('skips live-root promotion when no snapshot is provided', async () => {
    const mockSession: Session = {
      id: 'session-no-snapshot',
      title: 'No Snapshot',
      workspacePath: '/test',
      status: 'active',
      config: {},
      metadata: {},
    };

    const getSplit = mock(() => ({
      live: [9002],
      exited: [],
    }));
    const fakeAgentSession = {
      setOperationRegistryProvider: mock(() => {}),
      ensureOperationRegistryProvider: mock(() => {}),
      setCallerScopeResolver: mock(() => {}),
      setSpaceScopeResolver: mock(() => {}),
      getSessionData: mock(() => mockSession),
      cleanup: mock(async () => {
        getSplit.mockImplementation(() => ({
          live: [9002],
          exited: [],
        }));
      }),
      getTrackedAgentRootPidsSplit: getSplit,
      getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
    } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;

    sessionManager.registerSession(fakeAgentSession);
    listProcessesSpy.mockResolvedValue([
      { pid: 9002, ppid: 1, pgid: 9002, elapsedSeconds: 60, command: 'live-root' },
    ]);
    await sessionManager.interruptInMemorySession('session-no-snapshot');

    const split = sessionManager.getTrackedAgentRootPidsSplit();
    expect(split.live).toContain(9002);
    expect(split.exited).not.toContain(9002);
  });

  it('removes evicted live root past retention window (PID reuse safety)', async () => {
    const mockSession: Session = {
      id: 'session-reuse-safety',
      title: 'Reuse Safety',
      workspacePath: '/test',
      status: 'active',
      config: {},
      metadata: {},
    };

    const getSplit = mock(() => ({
      live: [9999],
      exited: [],
    }));
    const fakeAgentSession = {
      setOperationRegistryProvider: mock(() => {}),
      ensureOperationRegistryProvider: mock(() => {}),
      setCallerScopeResolver: mock(() => {}),
      setSpaceScopeResolver: mock(() => {}),
      getSessionData: mock(() => mockSession),
      cleanup: mock(async () => {
        getSplit.mockImplementation(() => ({
          live: [9999],
          exited: [],
        }));
      }),
      getTrackedAgentRootPidsSplit: getSplit,
      getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
    } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;

    sessionManager.registerSession(fakeAgentSession);
    listProcessesSpy.mockResolvedValue([
      { pid: 9999, ppid: 1, pgid: 9999, elapsedSeconds: 60, command: 'live-root' },
    ]);
    await sessionManager.interruptInMemorySession('session-reuse-safety');

    const RETENTION_MS = 15 * 60 * 1000;
    const futureNow = Date.now() + RETENTION_MS + 1000;

    const fakeSnapshot = [
      { pid: 9999, ppid: 1, pgid: 9999, elapsedSeconds: 60, command: 'unrelated' },
    ];
    (sessionManager as any).expireEvictedRoots(fakeSnapshot, futureNow);

    const after = sessionManager.getTrackedAgentRootPidsSplit();
    expect(after.live).not.toContain(9999);
    expect(after.exited).not.toContain(9999);
  });

  it('keeps evicted live root on successful identity verification via snapshot', async () => {
    const mockSession: Session = {
      id: 'session-identity-verified',
      title: 'Identity Verified',
      workspacePath: '/test',
      status: 'active',
      config: {},
      metadata: {},
    };

    const getSplit = mock(() => ({
      live: [7777],
      exited: [],
    }));
    const fakeAgentSession = {
      setOperationRegistryProvider: mock(() => {}),
      ensureOperationRegistryProvider: mock(() => {}),
      setCallerScopeResolver: mock(() => {}),
      setSpaceScopeResolver: mock(() => {}),
      getSessionData: mock(() => mockSession),
      cleanup: mock(async () => {
        getSplit.mockImplementation(() => ({
          live: [7777],
          exited: [],
        }));
      }),
      getTrackedAgentRootPidsSplit: getSplit,
      getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
    } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;

    sessionManager.registerSession(fakeAgentSession);
    listProcessesSpy.mockResolvedValue([
      { pid: 7777, ppid: 1, pgid: 7777, elapsedSeconds: 60, command: 'live-root' },
    ]);
    await sessionManager.interruptInMemorySession('session-identity-verified');

    const fakeSnapshot = [
      { pid: 7777, ppid: 1, pgid: 7777, elapsedSeconds: 60, command: 'live-root' },
    ];
    const split = sessionManager.getTrackedAgentRootPidsSplit(fakeSnapshot);
    expect(split.live).toContain(7777);
    expect(split.exited).not.toContain(7777);
  });

  it('removes evicted live root on PID reuse detected via startTime mismatch', async () => {
    const mockSession: Session = {
      id: 'session-pid-reuse',
      title: 'PID Reuse',
      workspacePath: '/test',
      status: 'active',
      config: {},
      metadata: {},
    };

    const getSplit = mock(() => ({
      live: [6666],
      exited: [],
    }));
    const fakeAgentSession = {
      setOperationRegistryProvider: mock(() => {}),
      ensureOperationRegistryProvider: mock(() => {}),
      setCallerScopeResolver: mock(() => {}),
      setSpaceScopeResolver: mock(() => {}),
      getSessionData: mock(() => mockSession),
      cleanup: mock(async () => {
        getSplit.mockImplementation(() => ({
          live: [6666],
          exited: [],
        }));
      }),
      getTrackedAgentRootPidsSplit: getSplit,
      getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
    } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;

    sessionManager.registerSession(fakeAgentSession);
    listProcessesSpy.mockResolvedValue([
      { pid: 6666, ppid: 1, pgid: 6666, elapsedSeconds: 60, command: 'original-process' },
    ]);
    await sessionManager.interruptInMemorySession('session-pid-reuse');

    const snapshot1 = [
      { pid: 6666, ppid: 1, pgid: 6666, elapsedSeconds: 60, command: 'original-process' },
    ];
    const first = sessionManager.getTrackedAgentRootPidsSplit(snapshot1);
    expect(first.live).toContain(6666);

    const snapshot2 = [
      { pid: 6666, ppid: 1, pgid: 6666, elapsedSeconds: 5, command: 'replaced-process' },
    ];
    const second = sessionManager.getTrackedAgentRootPidsSplit(snapshot2);
    expect(second.live).not.toContain(6666);
    expect(second.exited).not.toContain(6666);
  });

  it('refreshes evictedAt and startTime on same-PID re-eviction before watchdog poll', async () => {
    const mockSession: Session = {
      id: 'session-reevict',
      title: 'Re-Evict',
      workspacePath: '/test',
      status: 'active',
      config: {},
      metadata: {},
    };

    const getSplit1 = mock(() => ({
      live: [5555],
      exited: [],
    }));
    const fakeAgentSession1 = {
      setOperationRegistryProvider: mock(() => {}),
      ensureOperationRegistryProvider: mock(() => {}),
      setCallerScopeResolver: mock(() => {}),
      setSpaceScopeResolver: mock(() => {}),
      getSessionData: mock(() => mockSession),
      cleanup: mock(async () => {}),
      getTrackedAgentRootPidsSplit: getSplit1,
      getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
    } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;

    sessionManager.registerSession(fakeAgentSession1);
    listProcessesSpy.mockResolvedValue([
      { pid: 5555, ppid: 1, pgid: 5555, elapsedSeconds: 60, command: 'live-root' },
    ]);
    await sessionManager.unregisterSession('session-reevict');

    const first = sessionManager.getTrackedAgentRootPidsSplit([]);
    expect(first.live).toContain(5555);

    const getSplit2 = mock(() => ({
      live: [5555],
      exited: [],
    }));
    const fakeAgentSession2 = {
      setOperationRegistryProvider: mock(() => {}),
      ensureOperationRegistryProvider: mock(() => {}),
      setCallerScopeResolver: mock(() => {}),
      setSpaceScopeResolver: mock(() => {}),
      getSessionData: mock(() => ({ ...mockSession, id: 'session-reevict-2' })),
      cleanup: mock(async () => {}),
      getTrackedAgentRootPidsSplit: getSplit2,
      getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
    } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;

    sessionManager.registerSession(fakeAgentSession2);
    listProcessesSpy.mockResolvedValue([
      { pid: 5555, ppid: 1, pgid: 5555, elapsedSeconds: 60, command: 'live-root' },
    ]);
    await sessionManager.unregisterSession('session-reevict-2');

    const second = sessionManager.getTrackedAgentRootPidsSplit([]);
    expect(second.live).toContain(5555);
  });

  it('skips live-root preservation when identity baseline is unknown (listProcesses fails)', async () => {
    const mockSession: Session = {
      id: 'session-no-identity',
      title: 'No Identity',
      workspacePath: '/test',
      status: 'active',
      config: {},
      metadata: {},
    };

    const getSplit = mock(() => ({
      live: [4321],
      exited: [],
    }));
    const fakeAgentSession = {
      setOperationRegistryProvider: mock(() => {}),
      ensureOperationRegistryProvider: mock(() => {}),
      setCallerScopeResolver: mock(() => {}),
      setSpaceScopeResolver: mock(() => {}),
      getSessionData: mock(() => mockSession),
      cleanup: mock(async () => {}),
      getTrackedAgentRootPidsSplit: getSplit,
      getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
    } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;

    sessionManager.registerSession(fakeAgentSession);
    await sessionManager.interruptInMemorySession('session-no-identity');

    const split = sessionManager.getTrackedAgentRootPidsSplit([]);
    expect(split.live).not.toContain(4321);
    expect(split.exited).not.toContain(4321);
  });

  describe('getActiveSessions', () => {
    it('should return count from sessionCache', () => {
      expect(sessionManager.getActiveSessions()).toBe(0);
    });
  });

  describe('getTotalSessions', () => {
    it('should return the maintained session counter without listing sessions', () => {
      (mockDb.countHumanSessions as ReturnType<typeof mock>).mockReturnValue(2);

      expect(sessionManager.getTotalSessions()).toBe(2);
      expect(mockDb.listSessions).not.toHaveBeenCalled();
    });
  });

  describe('getGlobalToolsConfig', () => {
    it('should delegate to toolsConfigManager', () => {
      const result = sessionManager.getGlobalToolsConfig();

      expect(result).toBeDefined();
    });
  });

  describe('getFromDB', () => {
    it('should return session from database', () => {
      const mockSession = { id: 'test-id', title: 'Test' };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      const result = sessionManager.getSessionFromDB('test-id');

      expect(mockDb.getSession).toHaveBeenCalledWith('test-id');
      expect(result).toEqual(mockSession);
    });

    it('should return null if session not found', () => {
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(null);

      const result = sessionManager.getSessionFromDB('nonexistent');

      expect(result).toBeNull();
    });
  });

  describe('markOutputRemoved', () => {
    it('should delegate to sessionLifecycle', async () => {
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
        id: 'test-id',
        metadata: { removedOutputs: [] },
      });

      await sessionManager.markOutputRemoved('test-id', 'msg-uuid');

      expect(mockDb.updateSession).toHaveBeenCalled();
    });
  });

  describe('generateTitleAndRenameBranch', () => {
    it('should delegate to sessionLifecycle', async () => {
      const mockSession: Session = {
        id: 'test-id',
        title: 'Test',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: { titleGenerated: true },
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      sessionManager.getSession('test-id');

      const result = await sessionManager.generateTitleAndRenameBranch('test-id', 'test message');

      expect(result).toBeDefined();
    });
  });

  describe('initializeSessionWorkspace (deprecated)', () => {
    it('should delegate to generateTitleAndRenameBranch', async () => {
      const mockSession: Session = {
        id: 'test-id',
        title: 'Test',
        workspacePath: '/test',
        status: 'active',
        config: {},
        metadata: { titleGenerated: true },
      };
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(mockSession);

      sessionManager.getSession('test-id');

      const result = await sessionManager.initializeSessionWorkspace('test-id', 'test message');

      expect(result).toBeDefined();
    });
  });

  describe('getDatabase', () => {
    it('should return the database instance', () => {
      const db = sessionManager.getDatabase();

      expect(db).toBe(mockDb);
    });
  });

  describe('getSessionLifecycle', () => {
    it('should return the sessionLifecycle instance', () => {
      const lifecycle = sessionManager.getSessionLifecycle();

      expect(lifecycle).toBeDefined();
    });
  });

  describe('resetQuery hard reset', () => {
    function makePersistedSession(overrides: Partial<Session> = {}): Session {
      return {
        id: 'test-id',
        title: 'Test',
        workspacePath: '/test',
        status: 'active',
        config: {
          model: 'claude-sonnet-4-20250514',
          maxTokens: 8192,
          temperature: 1.0,
          queryMode: 'manual',
        },
        metadata: {
          messageCount: 2,
          totalTokens: 100,
          inputTokens: 40,
          outputTokens: 60,
          totalCost: 0.01,
          toolCallCount: 1,
        },
        sdkSessionId: 'sdk-session-123',
        ...overrides,
      } as Session;
    }

    it('keeps normal resetQuery behavior unless hardReset is explicitly requested', async () => {
      const persistedSession = makePersistedSession();
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(persistedSession);

      const oldSession = sessionManager.getSession('test-id');
      expect(oldSession).toBeInstanceOf(AgentSession);
      const lifecycleResetSpy = mock(async () => ({ success: true }));
      // biome-ignore lint: test mock access
      (oldSession as unknown as Record<string, unknown>).lifecycleManager = {
        reset: lifecycleResetSpy,
        cleanup: mock(async () => {}),
      };

      const result = await oldSession!.resetQuery({ restartQuery: true });

      expect(result).toEqual({ success: true });
      expect(lifecycleResetSpy).toHaveBeenCalledWith({ restartAfter: true });
      expect(sessionManager.getSession('test-id')).toBe(oldSession);

      await sessionManager.interruptInMemorySession('test-id');
    });

    it('reset without restart cancels and terminalizes durable jobs before replacement', async () => {
      const persistedSession = makePersistedSession();
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(persistedSession);
      const cancel = mock(() => ['pending-turn', 'pending-steer']);
      const markFailed = mock((_sessionId: string, uuid: string) => `db-${uuid}`);
      mockDb.getJobQueueRepo = mock(() => ({
        cancelForSessionWithMessages: cancel,
        cancelMailboxForSession: mock(() => []),
      }));
      mockDb.getSDKMessageRepo = mock(() => ({ markDeliveryFailedByUuid: markFailed }));

      const oldSession = sessionManager.getSession('test-id')!;
      const result = await oldSession.resetQuery({ restartQuery: false, hardReset: true });
      const freshSession = sessionManager.getSession('test-id')!;

      expect(result).toEqual({ success: true });
      expect(cancel).toHaveBeenCalledWith('test-id');
      expect(markFailed).toHaveBeenCalledWith('test-id', 'pending-turn');
      expect(markFailed).toHaveBeenCalledWith('test-id', 'pending-steer');
      expect(mockInternalEventBus.publish).toHaveBeenCalledWith('messages.statusChanged', {
        sessionId: 'test-id',
        messageIds: ['db-pending-turn', 'db-pending-steer'],
        status: 'failed',
      });
      expect(freshSession.getProcessingState().status).toBe('idle');
    });

    it('reset without restart fails materialized deferred rows that have no delivery job', async () => {
      const persistedSession = makePersistedSession();
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(persistedSession);
      const cancel = mock(() => [] as string[]);
      const markFailed = mock((_sessionId: string, uuid: string) => `db-${uuid}`);
      mockDb.getJobQueueRepo = mock(() => ({
        cancelForSessionWithMessages: cancel,
        cancelMailboxForSession: mock(() => []),
      }));
      mockDb.getSDKMessageRepo = mock(() => ({ markDeliveryFailedByUuid: markFailed }));
      mockDb.getUserMessageIdsByStatus = mock(() => [
        { dbId: 'row-1', uuid: 'deferred-no-job', timestamp: 1 },
        { dbId: 'row-2', uuid: undefined, timestamp: 2 },
      ]);

      const oldSession = sessionManager.getSession('test-id')!;
      const result = await oldSession.resetQuery({ restartQuery: false, hardReset: true });

      expect(result).toEqual({ success: true });
      expect(markFailed).toHaveBeenCalledWith('test-id', 'deferred-no-job');
      expect(mockInternalEventBus.publish).toHaveBeenCalledWith('messages.statusChanged', {
        sessionId: 'test-id',
        messageIds: ['db-deferred-no-job'],
        status: 'failed',
      });

      await sessionManager.interruptInMemorySession('test-id');
    });

    it('replaces the cached AgentSession instance without recreating the DB row', async () => {
      const persistedSession = makePersistedSession();
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(persistedSession);

      const oldSession = sessionManager.getSession('test-id');
      expect(oldSession).toBeInstanceOf(AgentSession);
      const cleanupSpy = spyOn(oldSession!, 'cleanup');

      const result = await oldSession!.resetQuery({ restartQuery: false, hardReset: true });
      const freshSession = sessionManager.getSession('test-id');

      expect(result).toEqual({ success: true });
      expect(freshSession).toBeInstanceOf(AgentSession);
      expect(freshSession).not.toBe(oldSession);
      expect(freshSession!.getSessionData().id).toBe('test-id');
      expect(freshSession!.getSessionData().sdkSessionId).toBe('sdk-session-123');
      expect(mockDb.createSession).not.toHaveBeenCalled();
      expect(mockDb.deleteSession).not.toHaveBeenCalled();
      expect(mockDb.deleteMessagesAfter).not.toHaveBeenCalled();
      expect(mockDb.deleteMessagesAtAndAfter).not.toHaveBeenCalled();
      expect(cleanupSpy).toHaveBeenCalled();
      expect(mockInternalEventBus.publish).toHaveBeenCalledWith('session.errorClear', {
        sessionId: 'test-id',
      });
      expect(mockInternalEventBus.publish).toHaveBeenCalledWith('session.reset', {
        sessionId: 'test-id',
        session: expect.objectContaining({ id: 'test-id' }),
        restartQuery: false,
      });

      await sessionManager.interruptInMemorySession('test-id');
    });

    it('preserves reset cost baseline on the existing session row', async () => {
      const persistedSession = makePersistedSession({
        metadata: {
          lastSdkCost: 0.05,
          costBaseline: 0.1,
        },
      });
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(persistedSession);

      const oldSession = sessionManager.getSession('test-id');
      await oldSession!.resetQuery({ restartQuery: false, hardReset: true });

      expect(mockDb.updateSession).toHaveBeenCalledWith(
        'test-id',
        expect.objectContaining({
          metadata: expect.objectContaining({
            lastSdkCost: 0,
          }),
        })
      );
      const updateSessionCalls = (mockDb.updateSession as ReturnType<typeof mock>).mock.calls;
      const costReset = updateSessionCalls.find((call) => call[1].metadata?.lastSdkCost === 0);
      expect(costReset?.[1].metadata.costBaseline).toBeCloseTo(0.15, 10);
      expect(persistedSession.metadata.costBaseline).toBe(0.1);
      expect(persistedSession.metadata.lastSdkCost).toBe(0.05);
      expect(persistedSession.sdkSessionId).toBe('sdk-session-123');
      expect(
        sessionManager.getSession('test-id')!.getSessionData().metadata.costBaseline
      ).toBeCloseTo(0.15, 10);

      await sessionManager.interruptInMemorySession('test-id');
    });

    it('replays pending messages on the fresh AgentSession when restart is requested', async () => {
      const persistedSession = makePersistedSession();
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(persistedSession);

      const oldSession = sessionManager.getSession('test-id');
      const order: string[] = [];
      const unregister = sessionManager.registerSessionResetSubscriber(async () => {
        order.push('subscriber:start');
        await Promise.resolve();
        order.push('subscriber:end');
      });
      let replayedSession: AgentSession | null = null;
      const replaySpy = spyOn(
        AgentSession.prototype,
        'replayPendingMessagesForImmediateMode'
      ).mockImplementation(async function (this: AgentSession) {
        order.push('replay');
        replayedSession = this;
      });

      try {
        const result = await oldSession!.resetQuery({ restartQuery: true, hardReset: true });
        const freshSession = sessionManager.getSession('test-id');

        expect(result).toEqual({ success: true });
        expect(freshSession).not.toBe(oldSession);
        expect(mockInternalEventBus.publish).toHaveBeenCalledWith('session.reset', {
          sessionId: 'test-id',
          session: expect.objectContaining({ id: 'test-id' }),
          restartQuery: true,
        });
        expect(replaySpy).toHaveBeenCalledTimes(1);
        expect(replayedSession).toBe(freshSession);
        expect(order).toEqual(['subscriber:start', 'subscriber:end', 'replay']);
      } finally {
        unregister();
        replaySpy.mockRestore();
        await sessionManager.interruptInMemorySession('test-id');
      }
    });

    it('coalesces concurrent hard resets for the same session', async () => {
      const persistedSession = makePersistedSession();
      (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue(persistedSession);

      const oldSession = sessionManager.getSession('test-id');
      expect(oldSession).toBeInstanceOf(AgentSession);
      (mockDb.getSession as ReturnType<typeof mock>).mockClear();
      const replaySpy = spyOn(
        AgentSession.prototype,
        'replayPendingMessagesForImmediateMode'
      ).mockImplementation(async () => {});

      let releaseCleanup: () => void = () => {};
      const cleanupPromise = new Promise<void>((resolve) => {
        releaseCleanup = resolve;
      });
      const cleanupSpy = spyOn(oldSession!, 'cleanup').mockImplementation(async () => {
        await cleanupPromise;
      });

      try {
        const firstReset = oldSession!.resetQuery({ restartQuery: true, hardReset: true });
        await Promise.resolve();
        const secondReset = oldSession!.resetQuery({ restartQuery: true, hardReset: true });

        releaseCleanup();
        const [firstResult, secondResult] = await Promise.all([firstReset, secondReset]);

        expect(firstResult).toEqual({ success: true });
        expect(secondResult).toEqual({ success: true });
        expect(cleanupSpy).toHaveBeenCalledTimes(1);
        expect(replaySpy).toHaveBeenCalledTimes(1);
        expect(sessionManager.getSession('test-id')).not.toBe(oldSession);
      } finally {
        replaySpy.mockRestore();
        await sessionManager.interruptInMemorySession('test-id');
      }
    });
  });

  describe('cleanup', () => {
    it('should transition through cleanup states', async () => {
      expect(sessionManager.getCleanupState()).toBe(CleanupState.IDLE);

      const cleanupPromise = sessionManager.cleanup();

      await cleanupPromise;

      expect(sessionManager.getCleanupState()).toBe(CleanupState.CLEANED);
    });

    it('should prevent concurrent cleanup', async () => {
      const cleanup1 = sessionManager.cleanup();
      const cleanup2 = sessionManager.cleanup();

      await Promise.all([cleanup1, cleanup2]);

      expect(sessionManager.getCleanupState()).toBe(CleanupState.CLEANED);
    });

    it('waits for workflow provisioning before cleaning the worker', async () => {
      const sessionId = 'space:s1:task:t1:exec:cleanup';
      const worker = {
        setOperationRegistryProvider: mock(() => {}),
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        getSessionData: mock(() => ({
          id: sessionId,
          status: 'active',
          config: {},
        })),
        mergeRuntimeMcpServers: mock(() => {}),
        isQueryActiveOrStarting: mock(() => false),
        getTrackedAgentRootPids: mock(() => []),
        cleanup: mock(async () => {}),
      } as unknown as AgentSession;
      sessionManager.registerSession(worker);
      const blockedSessionId = 'space:s1:task:t1:exec:blocked';
      const blockedWorker = {
        ...worker,
        setOperationRegistryProvider: mock(() => {}),
        ensureOperationRegistryProvider: mock(() => {}),
        setCallerScopeResolver: mock(() => {}),
        setSpaceScopeResolver: mock(() => {}),
        getSessionData: mock(() => ({
          id: blockedSessionId,
          status: 'active',
          config: {},
        })),
        cleanup: mock(async () => {}),
      } as unknown as AgentSession;
      sessionManager.registerSession(blockedWorker);

      let releaseProvisioning: (() => void) | undefined;
      let signalProvisioningStarted: (() => void) | undefined;
      const provisioningStarted = new Promise<void>((resolve) => {
        signalProvisioningStarted = resolve;
      });
      const provider = {
        reattachMemberSpaceTools: mock(async () => {}),
        provisionWorkflowSession: mock(
          () =>
            new Promise<void>((resolve) => {
              signalProvisioningStarted?.();
              releaseProvisioning = resolve;
            })
        ),
      };
      sessionManager.setSpaceRuntimeMcpProvider(provider);

      const lookup = sessionManager.getSessionAsync(sessionId);
      await provisioningStarted;
      const cleanup = sessionManager.cleanup();
      await Promise.resolve();

      expect(worker.cleanup).not.toHaveBeenCalled();
      await sessionManager.getSessionAsync(blockedSessionId);
      expect(provider.provisionWorkflowSession).toHaveBeenCalledTimes(1);

      releaseProvisioning?.();
      await Promise.all([lookup, cleanup]);

      expect(worker.cleanup).toHaveBeenCalledTimes(1);
      expect(sessionManager.getCleanupState()).toBe(CleanupState.CLEANED);
    });

    it('should unsubscribe from event bus', async () => {
      await sessionManager.cleanup();

      expect(eventHandlers.size).toBe(0);
    });

    it('should clear session cache', async () => {
      await sessionManager.cleanup();

      expect(sessionManager.getActiveSessions()).toBe(0);
    });

    it('should handle cleanup when already cleaned', async () => {
      await sessionManager.cleanup();
      expect(sessionManager.getCleanupState()).toBe(CleanupState.CLEANED);

      await sessionManager.cleanup();
      expect(sessionManager.getCleanupState()).toBe(CleanupState.CLEANED);
    });

    it('should complete without draining pending tasks (processor handles drain)', async () => {
      await sessionManager.cleanup();

      expect(sessionManager.getCleanupState()).toBe(CleanupState.CLEANED);
    });
  });

  describe('InternalEventBus subscriptions', () => {
    describe('message.persisted handler', () => {
      it('should handle message persisted events', async () => {
        const handler = eventHandlers.get('message.persisted');
        expect(handler).toBeDefined();

        await handler?.({
          sessionId: 'test-id',
          userMessageText: 'test message',
          needsWorkspaceInit: false,
          hasDraftToClear: false,
        });
      });

      it('should skip title generation when workspace already initialized', async () => {
        const handler = eventHandlers.get('message.persisted');

        await handler?.({
          sessionId: 'test-id',
          userMessageText: 'test message',
          needsWorkspaceInit: false,
          hasDraftToClear: false,
        });

        expect(mockInternalEventBus.publish).not.toHaveBeenCalledWith(
          'session.updated',
          expect.objectContaining({ source: 'title-generated' })
        );
      });

      it('should enqueue title generation job when needsWorkspaceInit is true', async () => {
        const handler = eventHandlers.get('message.persisted');

        await handler?.({
          sessionId: 'test-id',
          userMessageText: 'test message',
          needsWorkspaceInit: true,
          hasDraftToClear: false,
        });

        expect(mockJobQueue.enqueue).toHaveBeenCalledWith({
          queue: 'session.title_generation',
          payload: { sessionId: 'test-id', userMessageText: 'test message' },
          maxRetries: 2,
        });
      });

      it('waits for the title receipt before clearing the input draft', async () => {
        let release!: () => void;
        let entered!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const requested = new Promise<void>((resolve) => {
          entered = resolve;
        });
        bindGateway(mockJobQueue.db, {
          call: async () => {
            entered();
            await gate;
            return { id: 'title-job' };
          },
        } as unknown as DbGateway);
        (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
          id: 'test-id',
          metadata: { inputDraft: 'test message' },
        });
        let settled = false;
        const result = Promise.resolve(
          eventHandlers.get('message.persisted')?.({
            sessionId: 'test-id',
            userMessageText: 'test message',
            needsWorkspaceInit: true,
            hasDraftToClear: true,
          })
        ).then(() => {
          settled = true;
        });
        await requested;
        try {
          expect(settled).toBe(false);
          expect(mockDb.updateSession).not.toHaveBeenCalled();
        } finally {
          release();
        }
        await result;
        expect(mockDb.updateSession).toHaveBeenCalledWith(
          'test-id',
          expect.objectContaining({
            metadata: expect.objectContaining({ inputDraft: null }),
          })
        );
      });

      for (const failure of ['unavailable', 'rejected', 'receipt-loading', 'lost-after-commit']) {
        it(`preserves the draft without main replay when title admission is ${failure}`, async () => {
          const fixture = createMailboxTestDb();
          const inline = new DbGateway(':memory:', fixture.db);
          const getJob =
            failure === 'receipt-loading'
              ? spyOn(TitleJobRepository.prototype, 'getJob').mockImplementation(() => {
                  throw new Error('receipt loading failed');
                })
              : undefined;
          mockJobQueue.db = fixture.db;
          if (failure === 'rejected')
            fixture.db.exec(
              "CREATE TRIGGER reject_title BEFORE INSERT ON job_queue BEGIN SELECT RAISE(ABORT, 'title rejected'); END"
            );
          bindGateway(fixture.db, {
            call: async (...args) => {
              if (failure === 'unavailable') throw new Error('writer unavailable');
              const receipt = await Reflect.apply(inline.call, inline, args);
              if (failure === 'lost-after-commit') throw new Error('receipt lost');
              return receipt;
            },
          } as DbGateway);
          (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
            id: 'test-id',
            metadata: { inputDraft: 'test message' },
          });
          try {
            await eventHandlers.get('message.persisted')?.({
              sessionId: 'test-id',
              userMessageText: 'test message',
              needsWorkspaceInit: true,
              hasDraftToClear: true,
            });
            expect(mockDb.updateSession).not.toHaveBeenCalled();
            expect(mockJobQueue.enqueue).not.toHaveBeenCalled();
            const rows = fixture.jobsByQueue('session.title_generation');
            expect(rows).toHaveLength(failure === 'lost-after-commit' ? 1 : 0);
            if (failure === 'lost-after-commit') {
              expect(JSON.parse(rows[0].payload)).toEqual({
                sessionId: 'test-id',
                userMessageText: 'test message',
              });
              expect(rows[0].max_retries).toBe(2);
            }
          } finally {
            getJob?.mockRestore();
            fixture.close();
          }
        });
      }

      it('clears the draft on a direct match and keeps a staged transcript', async () => {
        const handler = eventHandlers.get('message.persisted');

        (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
          id: 'test-id',
          metadata: { inputDraft: 'test message', inputDraftVoicePending: 'voice' },
        });

        await handler?.({
          sessionId: 'test-id',
          userMessageText: 'test message',
          needsWorkspaceInit: false,
          hasDraftToClear: true,
        });

        expect(mockDb.updateSession).toHaveBeenCalledWith(
          'test-id',
          expect.objectContaining({
            metadata: expect.objectContaining({ inputDraft: null }),
          })
        );
        const call = mockDb.updateSession.mock.calls[0]?.[1] as {
          metadata: Record<string, unknown>;
        };
        expect(call.metadata.inputDraftVoicePending).toBeUndefined();
      });

      it('clears the draft and the staged transcript on a composition match', async () => {
        const handler = eventHandlers.get('message.persisted');

        (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
          id: 'test-id',
          metadata: { inputDraft: 'test message', inputDraftVoicePending: 'voice' },
        });

        await handler?.({
          sessionId: 'test-id',
          userMessageText: 'test message voice',
          needsWorkspaceInit: false,
          hasDraftToClear: true,
        });

        expect(mockDb.updateSession).toHaveBeenCalledWith(
          'test-id',
          expect.objectContaining({
            metadata: expect.objectContaining({
              inputDraft: null,
              inputDraftVoicePending: null,
            }),
          })
        );
      });

      it('writes nothing when the fresh draft matches neither the text nor the composition', async () => {
        const handler = eventHandlers.get('message.persisted');

        (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
          id: 'test-id',
          metadata: { inputDraft: 'newer edits', inputDraftVoicePending: 'voice' },
        });

        await handler?.({
          sessionId: 'test-id',
          userMessageText: 'test message',
          needsWorkspaceInit: false,
          hasDraftToClear: true,
        });

        expect(mockDb.updateSession).not.toHaveBeenCalled();
      });

      it("consumes only the staging when the sender's optimistic clear already emptied the draft", async () => {
        const handler = eventHandlers.get('message.persisted');

        (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
          id: 'test-id',
          metadata: { inputDraft: null, inputDraftVoicePending: 'voice' },
        });

        await handler?.({
          sessionId: 'test-id',
          userMessageText: 'typing voice',
          needsWorkspaceInit: false,
          hasDraftToClear: true,
          voicePendingSent: 'voice',
        });

        expect(mockDb.updateSession).toHaveBeenCalledWith('test-id', {
          metadata: { inputDraftVoicePending: null },
        });
        const call = mockDb.updateSession.mock.calls[0]?.[1] as {
          metadata: Record<string, unknown>;
        };
        expect(call.metadata.inputDraft).toBeUndefined();
      });

      it('keeps a staging that a later landing extended mid-send', async () => {
        const handler = eventHandlers.get('message.persisted');

        (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
          id: 'test-id',
          metadata: { inputDraft: null, inputDraftVoicePending: 'voice more' },
        });

        await handler?.({
          sessionId: 'test-id',
          userMessageText: 'typing voice',
          needsWorkspaceInit: false,
          hasDraftToClear: true,
          voicePendingSent: 'voice',
        });

        expect(mockDb.updateSession).not.toHaveBeenCalled();
      });

      it('consumes the staging when the sent text extends the pre-send composition', async () => {
        const handler = eventHandlers.get('message.persisted');

        (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
          id: 'test-id',
          metadata: { inputDraft: null, inputDraftVoicePending: 'voice' },
        });

        await handler?.({
          sessionId: 'test-id',
          userMessageText: 'typing voice now',
          needsWorkspaceInit: false,
          hasDraftToClear: true,
          voicePendingSent: 'voice',
        });

        expect(mockDb.updateSession).toHaveBeenCalledWith('test-id', {
          metadata: { inputDraftVoicePending: null },
        });
      });

      it('clears both the empty draft and the staging on a voice-only composition send', async () => {
        const handler = eventHandlers.get('message.persisted');

        (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
          id: 'test-id',
          metadata: { inputDraft: null, inputDraftVoicePending: 'voice' },
        });

        await handler?.({
          sessionId: 'test-id',
          userMessageText: 'voice',
          needsWorkspaceInit: false,
          hasDraftToClear: true,
        });

        expect(mockDb.updateSession).toHaveBeenCalledWith('test-id', {
          metadata: { inputDraft: null, inputDraftVoicePending: null },
        });
      });

      it("writes nothing when the sender's composition-match clear already consumed the staging", async () => {
        const handler = eventHandlers.get('message.persisted');

        (mockDb.getSession as ReturnType<typeof mock>).mockReturnValue({
          id: 'test-id',
          metadata: { inputDraft: null, inputDraftVoicePending: null },
        });

        await handler?.({
          sessionId: 'test-id',
          userMessageText: 'voice',
          needsWorkspaceInit: false,
          hasDraftToClear: true,
          voicePendingSent: 'voice',
        });

        expect(mockDb.updateSession).not.toHaveBeenCalled();
      });
    });

    describe('MCP registry / skills change handlers', () => {
      function makeFakeSession(id: string) {
        return {
          setOperationRegistryProvider: mock(() => {}),
          ensureOperationRegistryProvider: mock(() => {}),
          setCallerScopeResolver: mock(() => {}),
          setSpaceScopeResolver: mock(() => {}),
          getSessionData: mock(() => ({ id })),
          reconcileEffectiveMcpServers: mock(() => {}),
          cleanup: mock(async () => {}),
          getTrackedAgentRootPidsSplit: mock(() => ({ live: [], exited: [] })),
          getExitedRootPidTimestamps: mock(() => new Map<number, number>()),
        } as unknown as import('../../../../src/lib/agent/agent-session').AgentSession;
      }

      it('subscribes to mcp.registry.changed and skills.changed', () => {
        expect(mockInternalEventBus.subscribe).toHaveBeenCalledWith(
          'mcp.registry.changed',
          expect.any(Function),
          expect.any(Object)
        );
        expect(mockInternalEventBus.subscribe).toHaveBeenCalledWith(
          'skills.changed',
          expect.any(Function),
          expect.any(Object)
        );
      });

      it('reconciles every active session when mcp.registry.changed fires', () => {
        const fakeA = makeFakeSession('session-a');
        const fakeB = makeFakeSession('session-b');
        sessionManager.registerSession(fakeA);
        sessionManager.registerSession(fakeB);

        const handler = eventHandlers.get('mcp.registry.changed');
        expect(handler).toBeDefined();
        handler?.({ sessionId: 'global' });

        expect(fakeA.reconcileEffectiveMcpServers).toHaveBeenCalledTimes(1);
        expect(fakeB.reconcileEffectiveMcpServers).toHaveBeenCalledTimes(1);
      });

      it('reconciles every active session when skills.changed fires', () => {
        const fake = makeFakeSession('session-c');
        sessionManager.registerSession(fake);

        const handler = eventHandlers.get('skills.changed');
        expect(handler).toBeDefined();
        handler?.({ sessionId: 'global' });

        expect(fake.reconcileEffectiveMcpServers).toHaveBeenCalledTimes(1);
      });

      it('a reconcile failure on one session does not abort the others', () => {
        const exploding = makeFakeSession('session-explode');
        (exploding.reconcileEffectiveMcpServers as ReturnType<typeof mock>).mockImplementation(
          () => {
            throw new Error('boom');
          }
        );
        const ok = makeFakeSession('session-ok');
        sessionManager.registerSession(exploding);
        sessionManager.registerSession(ok);

        const handler = eventHandlers.get('mcp.registry.changed');
        expect(() => handler?.({ sessionId: 'global' })).not.toThrow();
        expect(ok.reconcileEffectiveMcpServers).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('CleanupState enum', () => {
    it('should have IDLE state', () => {
      expect(CleanupState.IDLE).toBe('idle');
    });

    it('should have CLEANING state', () => {
      expect(CleanupState.CLEANING).toBe('cleaning');
    });

    it('should have CLEANED state', () => {
      expect(CleanupState.CLEANED).toBe('cleaned');
    });
  });
});
