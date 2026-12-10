import { createDatabaseOperationCatalog } from '../operations/database-catalog.ts';
import { neoCloneParent, neoCoordinatorBinding, neoNightlyParent } from '../neo/session-policy.ts';
import { createNightlyChild } from '../neo/nightly-child.ts';
import type {
  OperationGuard,
  OperationRegistry,
  OperationRegistryProvider,
} from '../operations/registry.ts';
import { PLAIN_SESSION_SCOPE, type CallerScopeResolver } from '../operations/caller.ts';
import type { ScopeContribution } from '../briefings/contribution.ts';
import { NO_SESSION_SCOPE, type SessionScopeResolver } from '../briefings/scope-resolver.ts';
import type {
  ImageContent,
  MessageDeliveryMode,
  MessageHub,
  MessageImage,
  MessageOrigin,
  Session,
} from '@hyperneo/shared';
import { generateUUID, matchesDraftOrComposition } from '@hyperneo/shared';
import type { Database } from '../../storage/database.ts';
import type { SessionInputDraftSnapshot } from '../../storage/repositories/session-input-draft-write.ts';
import type { JobQueueProcessor } from '../../storage/job-queue-processor.ts';
import type { AppMcpServerRepository } from '../../storage/repositories/app-mcp-server-repository.ts';
import type { JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { sessionTitleEnqueueWrites } from '../../storage/repositories/session-title-enqueue-write.ts';
import { recordOperationRefusal } from '../../storage/repositories/operation-refusal-repository.ts';
import {
  AgentSession,
  type AgentSessionRuntimeOptions,
  RECENTLY_EXITED_ROOT_PID_RETENTION_MS,
} from '../agent/agent-session.ts';
import type { AuthManager } from '../auth-manager.ts';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import { handleSessionTitleGeneration } from '../job-handlers/session-title.handler.ts';
import { SESSION_TITLE_GENERATION } from '../job-queue-constants.ts';
import { Logger } from '../logger.ts';
import { teardownSessionDeliveries } from '../mailbox/cancellation.ts';
import { listProcesses, type ProcessSnapshot } from '../process-watchdog.ts';
import type { SettingsManager } from '../settings-manager.ts';
import type { SkillsManager } from '../skills-manager.ts';
import { WorktreeManager } from '../worktree-manager.ts';
import { MessagePersistence } from './message-persistence.ts';
import { ReferenceResolver } from './reference-resolver.ts';
import { SessionCache } from './session-cache.ts';
import type { SessionInputDraftCommitOutcome } from './session-input-draft-commit.ts';
import {
  type ArchiveResourcesTrigger,
  type CreateSessionParams,
  type DeleteResourcesTrigger,
  SessionLifecycle,
  type SessionLifecycleConfig,
} from './session-lifecycle.ts';
import {
  hasRuntimeWorkerOperations,
  isWorkflowSubSessionIdentity,
} from './sub-session-identity.ts';
import { ToolsConfigManager } from './tools-config.ts';

export interface SpaceRuntimeMcpProvider {
  reattachMemberSpaceTools(sessionId: string): Promise<void>;
  reattachWorkflowMcpServers?(session: AgentSession, missing: string[]): Promise<void>;
  provisionWorkflowSession?(
    session: AgentSession,
    options?: {
      startQuery?: boolean;
      replayPendingMessages?: boolean;
      onReplaySettled?: (succeeded: boolean) => void;
    }
  ): Promise<void>;
}

export enum CleanupState {
  IDLE = 'idle',
  CLEANING = 'cleaning',
  CLEANED = 'cleaned',
}

export class SessionManager {
  private logger: Logger;
  private worktreeManager: WorktreeManager;
  private internalEventBusUnsubscribers: Array<() => void> = [];
  private sessionResetSubscribers: Array<
    (event: { sessionId: string; session: Session; restartQuery: boolean }) => Promise<void> | void
  > = [];
  private started = false;

  private cleanupState: CleanupState = CleanupState.IDLE;
  private hardResetInFlight = new Map<string, Promise<{ success: boolean; error?: string }>>();

  private evictedLiveRootPids = new Map<number, { evictedAt: number; startTime: number }>();
  private evictedExitedRootPids = new Map<number, number>();

  private sessionCache: SessionCache;
  private directStopVerificationJobs = new Map<string, Promise<unknown>>();
  private sessionLifecycle: SessionLifecycle;
  readonly nightlyReview: ReturnType<typeof createNightlyChild>;
  private toolsConfigManager: ToolsConfigManager;
  private messagePersistence: MessagePersistence;
  private spaceRuntimeMcpProvider?: SpaceRuntimeMcpProvider;
  private loginRecovery?: AgentSessionRuntimeOptions['loginRecovery'];
  private operationRegistryProvider?: OperationRegistryProvider;
  private callerScopeResolver: CallerScopeResolver = PLAIN_SESSION_SCOPE;

  private spaceScopeResolver: SessionScopeResolver = NO_SESSION_SCOPE;
  private defaultOperationRegistryProvider?: OperationRegistryProvider;
  private defaultOperationRegistry?: OperationRegistry;
  private operationGuard?: OperationGuard;
  private mailboxDeferredReplaySuppressor?: (sessionId: string) => void;
  private workflowMcpProvisioning = new Map<
    string,
    { session: AgentSession; promise: Promise<void> }
  >();
  private workflowMcpProvisioned = new WeakSet<AgentSession>();
  private workflowQueryStarted = new WeakSet<AgentSession>();
  private workflowReplayCompleted = new WeakSet<AgentSession>();

  constructor(
    private db: Database,
    private messageHub: MessageHub,
    private authManager: AuthManager,
    private settingsManager: SettingsManager,
    private internalEventBus: InternalEventBus<DaemonInternalEventMap>,
    private config: SessionLifecycleConfig,
    private jobQueue: JobQueueRepository,
    private jobProcessor: JobQueueProcessor,
    private skillsManager?: SkillsManager,
    private appMcpServerRepo?: AppMcpServerRepository,
    private getGithubToken?: () => Promise<string | null>,
    private oxapRuntime?: (session: Session) => import('../agent/query-runner.ts').OxapQueryRuntime,
    private mcpOAuthProxy?: AgentSessionRuntimeOptions['mcpOAuthProxy']
  ) {
    this.logger = new Logger('SessionManager');
    this.nightlyReview = createNightlyChild(db, this, (error) =>
      this.logger.warn('Nightly review retirement failed', error)
    );
    this.worktreeManager = new WorktreeManager();

    this.toolsConfigManager = new ToolsConfigManager(db);

    const createAgentSession = (session: Session): AgentSession =>
      this.createAgentSessionFromSession(session);

    this.sessionCache = new SessionCache(createAgentSession, (sessionId: string) =>
      this.db.getSession(sessionId)
    );

    this.sessionLifecycle = new SessionLifecycle(
      db,
      this.worktreeManager,
      this.sessionCache,
      internalEventBus,
      messageHub,
      config,
      this.toolsConfigManager,
      createAgentSession
    );

    const referenceResolver = new ReferenceResolver();
    this.messagePersistence = new MessagePersistence(
      this.sessionCache,
      db,
      internalEventBus,
      this.jobQueue,
      referenceResolver,
      (sessionId) => this.getSessionForMessagePersistence(sessionId)
    );

    this.setupEventSubscriptions();
  }

  private needsSpaceRuntimeProvisioning(session: Session): boolean {
    return typeof session.context?.spaceId === 'string';
  }

  private createAgentSessionFromSession(
    session: Session,
    runtimeOptions: AgentSessionRuntimeOptions = {}
  ): AgentSession {
    const agentSession = new AgentSession(
      session,
      this.db,
      this.messageHub,
      this.internalEventBus,
      () => this.authManager.getCurrentApiKey(),
      this.skillsManager,
      this.appMcpServerRepo,
      undefined,
      session.config.toolGuards,
      {
        autoReplayPendingMessages: !this.needsSpaceRuntimeProvisioning(session),
        oxap: this.oxapRuntime?.(session),
        loginRecovery: this.loginRecovery,
        ...runtimeOptions,
        getGithubToken: this.getGithubToken,
        nightlyOperationServer: () => this.nightlyReview.operationServer(session.id),
        mcpOAuthProxy: this.mcpOAuthProxy,
        operationRegistryProvider: () => this.getOperationRegistry(),
        callerScopeResolver: (sessionId) => this.resolveCallerScope(sessionId),
        spaceScopeResolver: (sessionId) => this.resolveSpaceScope(sessionId),
        hardReset: (agentSession, options) => this.hardResetAgentSession(agentSession, options),
      }
    );
    if (this.spaceRuntimeMcpProvider) {
      const provider = this.spaceRuntimeMcpProvider;
      agentSession.onMissingMemberSpaceMcpServers = () =>
        provider.reattachMemberSpaceTools(session.id);
      if (provider.reattachWorkflowMcpServers) {
        const reattachWorkflowMcpServers = provider.reattachWorkflowMcpServers.bind(provider);
        agentSession.onMissingWorkflowMcpServers = async (target, missing) => {
          await reattachWorkflowMcpServers(target, missing);
        };
      }
    }
    if (this.mailboxDeferredReplaySuppressor) {
      const suppressor = this.mailboxDeferredReplaySuppressor;
      agentSession.suppressDeferredReplay = (sessionId) => suppressor(sessionId);
    }
    return agentSession;
  }

  private async preserveResetCostBaseline(
    agentSession: AgentSession,
    persistedSession: Session
  ): Promise<Session> {
    const currentSession = agentSession.getSessionData();
    const currentMetadata = currentSession.metadata ?? {};
    const lastSdkCost = currentMetadata.lastSdkCost || 0;
    if (lastSdkCost <= 0) return persistedSession;

    const costBaseline = currentMetadata.costBaseline || 0;
    const metadata = {
      ...currentMetadata,
      costBaseline: costBaseline + lastSdkCost,
      lastSdkCost: 0,
    };
    await this.db.updateSession(currentSession.id, { metadata });
    return { ...persistedSession, metadata };
  }

  private hardResetAgentSession(
    agentSession: AgentSession,
    options: { restartQuery: boolean }
  ): Promise<{ success: boolean; error?: string }> {
    const sessionId = agentSession.getSessionData().id;
    const existingReset = this.hardResetInFlight.get(sessionId);
    if (existingReset) {
      return existingReset;
    }

    const resetPromise = this.performHardResetAgentSession(agentSession, options).finally(() => {
      if (this.hardResetInFlight.get(sessionId) === resetPromise) {
        this.hardResetInFlight.delete(sessionId);
      }
    });
    this.hardResetInFlight.set(sessionId, resetPromise);

    return resetPromise;
  }

  registerSessionResetSubscriber(
    subscriber: (event: {
      sessionId: string;
      session: Session;
      restartQuery: boolean;
    }) => Promise<void> | void
  ): () => void {
    this.sessionResetSubscribers.push(subscriber);
    return () => {
      const index = this.sessionResetSubscribers.indexOf(subscriber);
      if (index !== -1) {
        this.sessionResetSubscribers.splice(index, 1);
      }
    };
  }

  private async emitSessionReset(event: {
    sessionId: string;
    session: Session;
    restartQuery: boolean;
  }): Promise<void> {
    await this.internalEventBus.publish('session.reset', event);
    for (const subscriber of this.sessionResetSubscribers) {
      await subscriber(event);
    }
  }

  private async performHardResetAgentSession(
    agentSession: AgentSession,
    options: { restartQuery: boolean }
  ): Promise<{ success: boolean; error?: string }> {
    const sessionId = agentSession.getSessionData().id;
    try {
      const persistedSession = this.db.getSession(sessionId);
      if (!persistedSession) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      const sessionForFreshInstance = await this.preserveResetCostBaseline(
        agentSession,
        persistedSession
      );

      if (!options.restartQuery) {
        const failedDbIds = await teardownSessionDeliveries(sessionId, {
          db: this.db,
          internalEventBus: this.internalEventBus,
          settleSkipped: (sid, messageUuid) =>
            this.getCachedSession(sid)?.settleSkippedDelivery(messageUuid) ?? Promise.resolve(),
        });
        if (failedDbIds.length > 0) {
          await this.internalEventBus
            .publish('messages.statusChanged', {
              sessionId,
              messageIds: failedDbIds,
              status: 'failed',
            })
            .catch(() => {});
        }
      }

      await this.internalEventBus.publish('session.errorClear', { sessionId });

      const freshSession = this.createAgentSessionFromSession(sessionForFreshInstance, {
        autoReplayPendingMessages: false,
      });
      this.sessionCache.set(sessionId, freshSession);

      let resetError: unknown;
      try {
        await this.emitSessionReset({
          sessionId,
          session: sessionForFreshInstance,
          restartQuery: options.restartQuery,
        });
      } catch (error) {
        resetError = error;
      }

      try {
        await agentSession.cleanup();
      } catch (error) {
        this.logger.error(
          `[SessionManager] hardResetAgentSession: cleanup failed for ${sessionId}:`,
          error
        );
      }

      if (resetError) throw resetError;

      if (options.restartQuery) {
        await freshSession.replayPendingMessagesForImmediateMode();
      }

      return { success: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`[SessionManager] hardResetAgentSession failed for ${sessionId}:`, error);
      return { success: false, error: errorMessage };
    }
  }

  start(): void {
    if (this.started) {
      throw new Error('SessionManager.start() called more than once');
    }
    this.started = true;
    this.jobProcessor.register(SESSION_TITLE_GENERATION, (job) =>
      handleSessionTitleGeneration(job, this.sessionLifecycle)
    );
  }

  private setupEventSubscriptions(): void {
    const unsubMessagePersisted = this.internalEventBus.subscribe(
      'message.persisted',
      async (data) => {
        const {
          sessionId,
          userMessageText,
          needsWorkspaceInit,
          hasDraftToClear,
          voicePendingSent,
        } = data;

        try {
          if (needsWorkspaceInit) {
            await gatewayFor(this.jobQueue.db).call(sessionTitleEnqueueWrites, 'enqueue', {
              queue: SESSION_TITLE_GENERATION,
              payload: { sessionId, userMessageText },
              maxRetries: 2,
            });
          }

          if (hasDraftToClear) {
            const beforeClear = this.getSessionFromDB(sessionId);
            const draft = beforeClear?.metadata?.inputDraft ?? '';
            const pending = beforeClear?.metadata?.inputDraftVoicePending ?? '';
            const match = matchesDraftOrComposition(draft, pending, userMessageText ?? '');
            if (match) {
              await this.sessionLifecycle.update(sessionId, {
                metadata: {
                  inputDraft: null,
                  ...(match === 'composition' ? { inputDraftVoicePending: null } : {}),
                },
              } as Partial<Session>);
            } else if (
              voicePendingSent !== undefined &&
              pending.trim() !== '' &&
              pending.trim() === voicePendingSent.trim()
            ) {
              await this.sessionLifecycle.update(sessionId, {
                metadata: { inputDraftVoicePending: null },
              } as Partial<Session>);
            }
          }
        } catch (error) {
          this.logger.error(
            `[SessionManager] Error in post-persistence processing for session ${sessionId}:`,
            error
          );
        }
      },
      { subscriberName: 'SessionManager.messagePersisted' }
    );
    this.internalEventBusUnsubscribers.push(unsubMessagePersisted);

    const unsubMcpRegistry = this.internalEventBus.subscribe(
      'mcp.registry.changed',
      () => {
        this.reconcileActiveSessionsMcp();
      },
      { subscriberName: 'SessionManager.mcpRegistryChanged' }
    );
    this.internalEventBusUnsubscribers.push(unsubMcpRegistry);

    const unsubSkills = this.internalEventBus.subscribe(
      'skills.changed',
      () => {
        this.reconcileActiveSessionsMcp();
      },
      { subscriberName: 'SessionManager.skillsChanged' }
    );
    this.internalEventBusUnsubscribers.push(unsubSkills);
    this.internalEventBusUnsubscribers.push(
      this.internalEventBus.subscribe(
        'session.updated',
        ({ sessionId, processingState }) =>
          this.nightlyReview.observe(sessionId, processingState?.status),
        { subscriberName: 'SessionManager.nightlyReview' }
      )
    );
  }

  private reconcileActiveSessionsMcp(): void {
    for (const [, agentSession] of this.sessionCache.entries()) {
      try {
        agentSession.reconcileEffectiveMcpServers();
      } catch (error) {
        this.logger.error(
          `[SessionManager] MCP reconcile failed for session ${agentSession.getSessionData().id}:`,
          error
        );
      }
    }
  }

  async createSession(params: CreateSessionParams): Promise<string> {
    return this.sessionLifecycle.create(params);
  }

  async generateTitleAndRenameBranch(
    sessionId: string,
    userMessageText: string
  ): Promise<{ title: string; isFallback: boolean }> {
    return this.sessionLifecycle.generateTitleAndRenameBranch(sessionId, userMessageText);
  }

  async initializeSessionWorkspace(
    sessionId: string,
    userMessageText: string
  ): Promise<{ title: string; isFallback: boolean }> {
    return this.generateTitleAndRenameBranch(sessionId, userMessageText);
  }

  getSession(sessionId: string): AgentSession | null {
    return this.sessionCache.get(sessionId);
  }

  coalesceDirectStopVerification<Result>(
    key: string,
    verify: () => Promise<Result>
  ): Promise<Result> {
    const pending = this.directStopVerificationJobs.get(key) as Promise<Result> | undefined;
    if (pending) return pending;
    const job = Promise.resolve().then(verify);
    this.directStopVerificationJobs.set(key, job);
    void job
      .finally(() => {
        if (this.directStopVerificationJobs.get(key) === job)
          this.directStopVerificationJobs.delete(key);
      })
      .catch(() => {});
    return job;
  }

  isSessionLoading(sessionId: string): boolean {
    return this.sessionCache.isLoading(sessionId);
  }

  isRuntimeSettingsPreparing(sessionId: string): boolean {
    return this.isSessionLoading(sessionId) || this.workflowMcpProvisioning.has(sessionId);
  }

  getCachedSession(sessionId: string): AgentSession | null {
    return this.sessionCache.has(sessionId) ? this.sessionCache.get(sessionId) : null;
  }

  getCachedSessions(): AgentSession[] {
    const sessions: AgentSession[] = [];
    for (const [, session] of this.sessionCache.entries()) {
      sessions.push(session);
    }
    return sessions;
  }

  getOperationRegistry(): OperationRegistry {
    const registry =
      this.operationRegistryProvider?.() ??
      this.defaultOperationRegistryProvider?.() ??
      (this.defaultOperationRegistry ??= createDatabaseOperationCatalog(this.db, this.jobQueue));
    return this.operationGuard ? { ...registry, guard: this.operationGuard } : registry;
  }

  setOperationGuard(guard: OperationGuard): void {
    this.operationGuard = guard;
  }

  setDefaultOperationRegistryProvider(provider: OperationRegistryProvider): void {
    this.defaultOperationRegistryProvider = provider;
  }

  setOperationRegistryProvider(provider: OperationRegistryProvider): void {
    this.operationRegistryProvider = provider;
    for (const session of this.getCachedSessions())
      session.ensureOperationRegistryProvider(() => this.getOperationRegistry());
  }

  resolveCallerScope(sessionId: string) {
    if (neoCoordinatorBinding(this.db, sessionId)) return { role: 'neo' as const };
    const neo = neoCloneParent(this.db, sessionId);
    if (neo) return { role: 'neo' as const, sessionId: neo, cloneSessionId: sessionId };
    if (this.db.isOpenGoalRoundSession(sessionId)) return { role: 'goal_round' as const };
    return this.callerScopeResolver(sessionId);
  }

  setCallerScopeResolver(resolver: CallerScopeResolver): void {
    this.callerScopeResolver = resolver;
  }

  resolveSpaceScope(sessionId: string): ScopeContribution | undefined {
    return this.spaceScopeResolver(sessionId);
  }

  setSpaceScopeResolver(resolver: SessionScopeResolver): void {
    this.spaceScopeResolver = resolver;
  }

  setSpaceRuntimeMcpProvider(provider: SpaceRuntimeMcpProvider): void {
    this.spaceRuntimeMcpProvider = provider;
  }

  setLoginRecovery(loginRecovery: NonNullable<AgentSessionRuntimeOptions['loginRecovery']>): void {
    this.loginRecovery = loginRecovery;
  }

  setMailboxDeferredReplaySuppressor(suppressor: (sessionId: string) => void): void {
    this.mailboxDeferredReplaySuppressor = suppressor;
    for (const session of this.getCachedSessions()) {
      session.suppressDeferredReplay = (sessionId) => suppressor(sessionId);
    }
  }

  private isWorkflowSubSession(session: AgentSession): boolean {
    return isWorkflowSubSessionIdentity(session.getSessionData().id);
  }

  private provisioningSatisfies(
    session: AgentSession,
    options: { startQuery?: boolean; replayPendingMessages?: boolean }
  ): boolean {
    if (options.startQuery !== false && !this.workflowQueryStarted.has(session)) return false;
    if (
      options.startQuery !== false &&
      options.replayPendingMessages !== false &&
      !this.workflowReplayCompleted.has(session)
    ) {
      return false;
    }
    return true;
  }

  private async provisionWorkflowMcpServers(
    session: AgentSession,
    options: { startQuery?: boolean; replayPendingMessages?: boolean } = {}
  ): Promise<void> {
    if (this.cleanupState !== CleanupState.IDLE) return;
    if (!this.isWorkflowSubSession(session)) return;
    if (this.workflowMcpProvisioned.has(session)) {
      if (this.provisioningSatisfies(session, options)) return;
    }
    if (session.getSessionData().status === 'archived') return;

    const provider = this.spaceRuntimeMcpProvider;
    if (!provider?.provisionWorkflowSession) return;

    const sessionId = session.getSessionData().id;
    for (;;) {
      const existing = this.workflowMcpProvisioning.get(sessionId);
      if (!existing) break;
      if (existing.session === session) {
        await existing.promise;
        if (this.provisioningSatisfies(session, options)) return;
      } else {
        await existing.promise.catch(() => {});
        const cached = this.getCachedSession(sessionId);
        if (cached !== session) {
          if (cached) await this.provisionWorkflowMcpServers(cached, options);
          return;
        }
        if (this.provisioningSatisfies(session, options)) return;
      }
      if (this.cleanupState !== CleanupState.IDLE) return;
    }

    if (this.cleanupState !== CleanupState.IDLE) return;

    let replaySucceeded = false;
    const provisioning = provider
      .provisionWorkflowSession(session, {
        ...options,
        onReplaySettled: (succeeded) => {
          replaySucceeded = succeeded;
        },
      })
      .finally(() => {
        if (this.workflowMcpProvisioning.get(sessionId)?.promise === provisioning) {
          this.workflowMcpProvisioning.delete(sessionId);
        }
      });
    this.workflowMcpProvisioning.set(sessionId, { session, promise: provisioning });
    await provisioning;
    if (this.cleanupState !== CleanupState.IDLE) return;
    if (hasRuntimeWorkerOperations(session.getSessionData().config)) {
      this.workflowMcpProvisioned.add(session);
      if (options.startQuery !== false && session.isQueryActiveOrStarting()) {
        this.workflowQueryStarted.add(session);
      }
      if (
        options.startQuery !== false &&
        options.replayPendingMessages !== false &&
        replaySucceeded
      ) {
        this.workflowReplayCompleted.add(session);
      }
    }
  }

  private async getSessionForMessagePersistence(sessionId: string): Promise<AgentSession | null> {
    const session = await this.getSessionAsync(sessionId, {
      startQuery: false,
      replayPendingMessages: false,
    });
    if (!session) return null;
    if (
      this.isWorkflowSubSession(session) &&
      !hasRuntimeWorkerOperations(session.getSessionData().config)
    ) {
      return null;
    }
    return session;
  }

  getSessionLifecycle(): SessionLifecycle {
    return this.sessionLifecycle;
  }

  getWorktreeManager(): WorktreeManager {
    return this.worktreeManager;
  }

  async getSessionAsync(
    sessionId: string,
    options: { startQuery?: boolean; replayPendingMessages?: boolean } = {},
    waitForHistory = true
  ): Promise<AgentSession | null> {
    if (this.db.getDataMigrationStatus().state !== 'complete')
      await this.db.waitForSdkMessageColumns(sessionId, waitForHistory);
    let session = await this.sessionCache.getAsync(sessionId);
    while (session) {
      await this.provisionWorkflowMcpServers(session, options);
      const current = this.getCachedSession(sessionId);
      if (current === session) return session;
      session = current;
    }
    return null;
  }

  async getSessionForControl(sessionId: string): Promise<AgentSession | null> {
    if (this.db.getDataMigrationStatus().state !== 'complete')
      await this.db.waitForSdkMessageColumns(sessionId, false);
    let session = await this.sessionCache.getAsync(sessionId);
    while (session) {
      const inFlight = this.workflowMcpProvisioning.get(sessionId);
      if (!inFlight) return session;
      await inFlight.promise.catch(() => {});
      session = await this.sessionCache.getAsync(sessionId);
    }
    return null;
  }

  registerSession(agentSession: AgentSession): void {
    agentSession.ensureOperationRegistryProvider(() => this.getOperationRegistry());
    agentSession.setCallerScopeResolver((sessionId) => this.resolveCallerScope(sessionId));
    agentSession.setSpaceScopeResolver((sessionId) => this.resolveSpaceScope(sessionId));
    if (this.mailboxDeferredReplaySuppressor) {
      const suppressor = this.mailboxDeferredReplaySuppressor;
      agentSession.suppressDeferredReplay = (sessionId) => suppressor(sessionId);
    }
    this.sessionCache.set(agentSession.getSessionData().id, agentSession);
  }

  *getTrackedAgentRootPids(): Iterable<number> {
    for (const [, agentSession] of this.sessionCache.entries()) {
      yield* agentSession.getTrackedAgentRootPids();
    }
  }

  getTrackedAgentRootPidsSplit(snapshot?: ProcessSnapshot[]): { live: number[]; exited: number[] } {
    this.expireEvictedRoots(snapshot);
    const live: number[] = [];
    const exited: number[] = [];
    for (const [, agentSession] of this.sessionCache.entries()) {
      const split = agentSession.getTrackedAgentRootPidsSplit();
      live.push(...split.live);
      exited.push(...split.exited);
    }
    for (const pid of this.evictedLiveRootPids.keys()) {
      if (!live.includes(pid)) {
        live.push(pid);
      }
    }
    for (const pid of this.evictedExitedRootPids.keys()) {
      if (!exited.includes(pid)) {
        exited.push(pid);
      }
    }
    return { live, exited };
  }

  async unregisterSession(sessionId: string, expected?: AgentSession): Promise<void> {
    const agentSession = this.sessionCache.has(sessionId) ? this.sessionCache.get(sessionId) : null;
    if (expected && agentSession !== expected) return;
    if (agentSession) {
      await this.preserveRootPids(agentSession);
    }
    if (expected && this.getCachedSession(sessionId) !== expected) return;
    this.sessionCache.remove(sessionId);
  }

  async injectMessage(
    sessionId: string,
    message: string,
    opts?: { deliveryMode?: MessageDeliveryMode; origin?: MessageOrigin }
  ): Promise<void> {
    await this.messagePersistence.persist({
      sessionId,
      messageId: generateUUID(),
      content: message,
      deliveryMode: opts?.deliveryMode,
      origin: opts?.origin,
      mailboxOrigin: 'space_inject',
    });
  }

  async sendUserMessage(data: {
    sessionId: string;
    messageId: string;
    content: string;
    images?: Array<MessageImage | ImageContent>;
    deliveryMode?: MessageDeliveryMode;
    mailboxOrigin?: 'space_agent';
  }): Promise<void> {
    await this.messagePersistence.persist(data);
  }

  listSessions(options?: {
    status?: string;
    includeArchived?: boolean;
    includeSpaceSessions?: boolean;
  }): Session[] {
    return this.db.listSessions(options);
  }

  async updateSession(sessionId: string, updates: Partial<Session>): Promise<void> {
    return this.sessionLifecycle.update(sessionId, updates);
  }

  captureInputDraft(sessionId: string): SessionInputDraftSnapshot | null {
    return this.db.captureSessionInputDraft(sessionId);
  }

  updateInputDraftIf(
    snapshot: SessionInputDraftSnapshot,
    text: string | null
  ): Promise<SessionInputDraftCommitOutcome> {
    return this.sessionLifecycle.updateInputDraftIf(snapshot, text);
  }

  getSessionFromDB(sessionId: string): Session | null {
    return this.sessionLifecycle.getFromDB(sessionId);
  }

  async markOutputRemoved(sessionId: string, messageUuid: string): Promise<void> {
    return this.sessionLifecycle.markOutputRemoved(sessionId, messageUuid);
  }

  cleanupArchivedWorktree(sessionId: string) {
    return this.sessionLifecycle.cleanupArchivedWorktree(sessionId);
  }

  async grantOperationMcp(sessionId: string) {
    const session = await this.getSessionForControl(sessionId);
    if (!session) throw new Error('Operations MCP requires an open session.');
    return this.sessionLifecycle.operationMcpSession(sessionId).grant(session);
  }

  async grantNightlyOperationMcp(sessionId: string) {
    const parent = neoNightlyParent(this.db, sessionId);
    if (!parent) throw new Error('Operations MCP requires an open nightly Neo session.');
    const active = () => neoNightlyParent(this.db, sessionId) === parent;
    return this.sessionLifecycle.operationMcpSession(sessionId).grantScoped(
      sessionId,
      [
        () => this.getOperationRegistry(),
        () => {
          if (!active()) throw new Error('The nightly Neo session is no longer open.');
          return { role: 'neo', sessionId: parent, cloneSessionId: sessionId };
        },
        (refusal) =>
          this.db.gateway.run(recordOperationRefusal, { refusal, sessionId, at: Date.now() }),
        'neo_clone',
      ],
      active
    );
  }

  async attachOperationMcp(sessionId: string, directory: string) {
    const session = await this.getSessionForControl(sessionId);
    if (!session) throw new Error('Operations MCP requires an open session.');
    return this.sessionLifecycle.operationMcpSession(sessionId).capability(session, directory);
  }

  async archiveSessionResources(sessionId: string, trigger: ArchiveResourcesTrigger) {
    const inFlight = this.workflowMcpProvisioning.get(sessionId);
    if (inFlight) {
      await this.sessionLifecycle.update(sessionId, { status: 'archived' });
      inFlight.session.getSessionData().status = 'archived';
      await inFlight.promise.catch(() => {});
    }
    return this.sessionLifecycle.archiveResources(sessionId, trigger);
  }

  async deleteSessionResources(sessionId: string, trigger: DeleteResourcesTrigger): Promise<void> {
    const inFlight = this.workflowMcpProvisioning.get(sessionId);
    if (inFlight) {
      await this.sessionLifecycle.update(sessionId, { status: 'archived' });
      inFlight.session.getSessionData().status = 'archived';
      await inFlight.promise.catch(() => {});
    }
    return this.sessionLifecycle.deleteResources(sessionId, trigger);
  }

  async interruptInMemorySession(sessionId: string): Promise<void> {
    const agentSession = this.sessionCache.has(sessionId) ? this.sessionCache.get(sessionId) : null;
    if (agentSession) {
      try {
        await agentSession.cleanup();
      } catch (error) {
        this.logger.error(
          `[SessionManager] interruptInMemorySession: cleanup failed for ${sessionId}:`,
          error
        );
      }
      await this.preserveRootPids(agentSession);
    }
    this.sessionCache.remove(sessionId);
  }

  listCachedProviderSessionIds(providerId: string): string[] {
    return Array.from(this.sessionCache.entries())
      .filter(([, agentSession]) => agentSession.getSessionData().config.provider === providerId)
      .map(([sessionId]) => sessionId);
  }

  async interruptCachedProviderSessions(providerId: string): Promise<void> {
    const sessionIds = this.listCachedProviderSessionIds(providerId);
    await Promise.all(sessionIds.map((sessionId) => this.interruptInMemorySession(sessionId)));
  }

  async interruptProviderSessions(providerId: string): Promise<void> {
    const sessions = this.db
      .listSessions({ includeArchived: true, includeSpaceSessions: true })
      .filter((session) => session.config.provider === providerId);
    const sessionIds = new Set(sessions.map((session) => session.id));
    for (const [sessionId, agentSession] of this.sessionCache.entries()) {
      const session = agentSession.getSessionData();
      if (session.config.provider === providerId) {
        sessionIds.add(sessionId);
      }
    }
    await Promise.all(
      Array.from(sessionIds, async (sessionId) => {
        await this.interruptInMemorySession(sessionId);
      })
    );
  }

  async interruptProviderSessionsById(sessionIds: string[]): Promise<void> {
    await Promise.all(sessionIds.map((sessionId) => this.interruptInMemorySession(sessionId)));
  }

  getActiveSessions(): number {
    return this.sessionCache.getActiveCount();
  }

  getTotalSessions(): number {
    return this.db.countHumanSessions();
  }

  private async preserveRootPids(agentSession: AgentSession): Promise<void> {
    const split = agentSession.getTrackedAgentRootPidsSplit();

    const startTimeByPid = new Map<number, number>();
    let now = Date.now();
    if (split.live.length > 0) {
      try {
        const snapshot = await listProcesses();
        now = Date.now();
        for (const snap of snapshot) {
          if (split.live.includes(snap.pid)) {
            startTimeByPid.set(snap.pid, now - snap.elapsedSeconds * 1000);
          }
        }
      } catch {}
    }

    for (const pid of split.live) {
      const newStartTime = startTimeByPid.get(pid) ?? 0;
      const existing = this.evictedLiveRootPids.get(pid);
      if (existing) {
        existing.evictedAt = now;
        if (newStartTime !== 0) {
          existing.startTime = newStartTime;
        }
      } else if (newStartTime !== 0) {
        this.evictedLiveRootPids.set(pid, {
          evictedAt: now,
          startTime: newStartTime,
        });
      }
    }
    const exitTimestamps = agentSession.getExitedRootPidTimestamps();
    for (const [pid, exitedAt] of exitTimestamps) {
      this.evictedExitedRootPids.set(pid, exitedAt);
    }
  }

  private expireEvictedRoots(snapshot: ProcessSnapshot[] = [], now = Date.now()): void {
    const snapshotByPid = new Map<number, ProcessSnapshot>();
    for (const snap of snapshot) snapshotByPid.set(snap.pid, snap);

    for (const [pid, meta] of this.evictedLiveRootPids) {
      if (now - meta.evictedAt > RECENTLY_EXITED_ROOT_PID_RETENTION_MS) {
        this.evictedLiveRootPids.delete(pid);
        continue;
      }

      if (snapshot.length === 0) continue;

      const snap = snapshotByPid.get(pid);
      if (!snap) {
        this.evictedLiveRootPids.delete(pid);
        this.evictedExitedRootPids.set(pid, now);
        continue;
      }

      const currentStartTime = now - snap.elapsedSeconds * 1000;
      if (Math.abs(currentStartTime - meta.startTime) > 1000) {
        this.evictedLiveRootPids.delete(pid);
      }
    }

    for (const [pid, exitedAt] of this.evictedExitedRootPids) {
      if (now - exitedAt > RECENTLY_EXITED_ROOT_PID_RETENTION_MS) {
        this.evictedExitedRootPids.delete(pid);
      }
    }
  }

  getGlobalToolsConfig() {
    return this.toolsConfigManager.getGlobal();
  }

  async cleanup(): Promise<void> {
    if (this.cleanupState !== CleanupState.IDLE) {
      return;
    }

    this.cleanupState = CleanupState.CLEANING;

    try {
      this.nightlyReview.dispose();
      await this.sessionLifecycle.closeOperationMcp();
      for (const unsubscribe of this.internalEventBusUnsubscribers) {
        try {
          unsubscribe();
        } catch (error) {
          this.logger.error(
            `[SessionManager] Error during InternalEventBus<DaemonInternalEventMap> unsubscribe:`,
            error
          );
        }
      }
      this.internalEventBusUnsubscribers = [];
      this.sessionResetSubscribers = [];

      const provisioning = Array.from(this.workflowMcpProvisioning.values(), ({ promise }) =>
        promise.catch((error) => {
          this.logger.error('[SessionManager] Error awaiting workflow provisioning:', error);
        })
      );
      await Promise.all(provisioning);

      const cleanupPromises: Promise<void>[] = [];
      for (const [sessionId, agentSession] of this.sessionCache.entries()) {
        cleanupPromises.push(
          agentSession.cleanup().catch((error) => {
            this.logger.error(`[SessionManager] Error cleaning up session ${sessionId}:`, error);
          })
        );
      }

      await Promise.all(cleanupPromises);

      this.sessionCache.clear();
      this.hardResetInFlight.clear();

      this.cleanupState = CleanupState.CLEANED;
    } catch (error) {
      this.cleanupState = CleanupState.IDLE;
      this.logger.error(`[SessionManager] Cleanup failed, state rolled back to IDLE:`, error);
      throw error;
    }
  }

  getCleanupState(): CleanupState {
    return this.cleanupState;
  }

  getDatabase(): Database {
    return this.db;
  }
}
