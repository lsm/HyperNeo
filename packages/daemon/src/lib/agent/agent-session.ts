import { NEO_NIGHTLY_PREFIX, neoCompactionView } from '../neo/session-policy.ts';
import { canonicalThinkingLevel, storedThinking } from '../thinking-level-write.ts';
import type {
  SessionToolApplication,
  SessionToolChoiceKey,
} from '@hyperneo/shared/types/session-tool-choice';
import { sdkPendingRemoval } from '../../storage/repositories/sdk-message-transactions.ts';
import type { ChildProcess } from 'node:child_process';
import type {
  AgentProcessingState,
  ChatMessage,
  ContextInfo,
  CurrentModelInfo,
  DeclarativeToolGuard,
  FallbackModelEntry,
  McpHttpServerConfig,
  McpServerConfig,
  MessageContent,
  MessageHub,
  MessageOrigin,
  ModelInfo,
  PendingModelSwitch,
  ProcessingWaiting,
  Provider,
  QuestionDraftResponse,
  RateLimitHoldReason,
  RewindMode,
  RewindPreview,
  RewindResult,
  SelectiveRewindResult,
  Session,
  SessionConfig,
  SessionContext,
  SessionFeatures,
  SessionMetadata,
  SessionType,
  SkillEnablementOverride,
  SystemPromptConfig,
  Thinking,
} from '@hyperneo/shared';
import { generateUUID, DEFAULT_WORKER_FEATURES as WORKER_FEATURES } from '@hyperneo/shared';
import type { McpSetServersResult, SDKUserMessage } from '@hyperneo/shared/sdk';
import type { SessionToolInventory } from '@hyperneo/shared/types/observed-tool-inventory';
import { isOxapHarness, oxapCompactCommand } from '@hyperneo/shared/types/oxap-harnesses';
import { savedOxapCodexReasoning, sdkFallbackProviders } from './session-engine.ts';
import type { Database } from '../../storage/database.ts';
import type { SDKTranscriptCheck } from '../sdk-session-file-manager.ts';
import { AgentChildProcessRepository } from '../../storage/repositories/agent-child-process-repository.ts';
import { recordOperationRefusal } from '../../storage/repositories/operation-refusal-repository.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { readDeliveryReconcile } from '../../storage/repositories/delivery-reconcile-read.ts';
import type { SendStatus } from '../../storage/repositories/sdk-message-repository.ts';
import type { OperationRefusal } from '../operations/mcp-adapter.ts';
import { assembleSessionBriefing } from '../briefings/assemble-session-briefing.ts';
import type { AuthoredCapabilityContribution } from '../briefings/contribution.ts';
import { NO_SESSION_SCOPE, type SessionScopeResolver } from '../briefings/scope-resolver.ts';
import { ErrorCategory, ErrorManager, type StructuredError } from '../error-manager.ts';
import { runLagPhase } from '../event-loop-activity.ts';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import {
  createLoginRecovery,
  type LoginRecoveryFacts,
  type LoginRecoveryPlan,
  type LoginRefreshState,
} from './login-recovery.ts';
import { Logger } from '../logger.ts';
import { OxapReopenRefusedError } from '../oxap/oxap-reopen.ts';
import { reservedMcpRenameSource } from '../mcp/built-in-servers.ts';
import {
  type CallerScopeResolver,
  PLAIN_SESSION_SCOPE,
  resolveCallerIdentity,
} from '../operations/caller.ts';
import { createDatabaseOperationCatalog } from '../operations/database-catalog.ts';
import { operationsCapabilityContribution } from '../operations/door-briefing.ts';
import { createOperationMcpServer } from '../operations/mcp-server.ts';
import { readDesktopAppBuild } from '../desktop/app-build.ts';
import { desktopTodosRead, selectTodoWorkerReportTarget } from '../desktop/opt-in.ts';
import { formatHandoff, supportsDesktopHandoff } from '../desktop/context-handoff.ts';
import {
  desktopContextHandoffReads,
  desktopContextHandoffWrites,
} from '../../storage/repositories/desktop-context-handoff-worker.ts';
import {
  enabledOperationPacks,
  type OperationRegistry,
  type OperationRegistryProvider,
} from '../operations/registry.ts';
import { SettingsManager } from '../settings-manager.ts';
import {
  NETWORK_OUTAGE_NOTICE,
  NetworkOutagePause,
  probeProviderUrl,
  providerProbeUrl,
} from './network-outage-pause.ts';
import { runRateLimitManualCancel } from './rate-limit-manual-cancel.ts';
import { runRateLimitManualRetry } from './rate-limit-manual-retry.ts';
import { getDataDir } from '../data-dir.ts';
import type { DesktopTurn } from '../desktop/host-dispatch.ts';

export const RECENTLY_EXITED_ROOT_PID_RETENTION_MS = 15 * 60 * 1000;

const SESSION_RECONCILE_INTERVAL_MS = 60_000;

const CLEAR_CONFIRM_TIMEOUT_MS = 45_000;

export class ClearConversationCancelledError extends Error {
  constructor() {
    super('clearConversationContext cancelled by query teardown');
    this.name = 'ClearConversationCancelledError';
  }
}

export class ClearConversationUnsupportedError extends Error {
  constructor(
    message = 'Clearing a Codex conversation is not supported yet. The existing thread was not cleared.'
  ) {
    super(message);
    this.name = 'ClearConversationUnsupportedError';
  }
}

interface NoPidTrackedProcess {
  proc: TrackedAgentProcess;
  exitPromise?: Promise<void>;
  forceKillTimer?: ReturnType<typeof setTimeout>;
}

export interface PromptProvenanceInit {
  source: string;
  hash: string;
  agentId?: string;
  agentName?: string;
  workflowRunId?: string;
  workflowId?: string;
  nodeId?: string;
  nodeName?: string;
}

export interface AgentSessionInit {
  sessionId: string;

  title?: string;

  workspacePath: string;

  systemPrompt?: SystemPromptConfig;

  promptProvenance?: PromptProvenanceInit;

  mcpServers?: Record<string, McpServerConfig>;

  features?: SessionFeatures;

  context?: SessionContext;

  type?: SessionType;

  model?: string;

  provider?: string;

  thinkingLevel?: import('@hyperneo/shared').Thinking;

  coordinatorMode?: boolean;

  agent?: string;

  agents?: Record<string, import('@hyperneo/shared').AgentDefinition>;

  sdkToolsPreset?: import('@hyperneo/shared').ToolsPresetConfig;

  allowedTools?: string[];

  disallowedTools?: string[];

  skillOverrides?: SkillEnablementOverride[];
  toolGuards?: DeclarativeToolGuard[];
  settingSources?: import('@hyperneo/shared').SettingSource[];
}

export interface AgentSessionRuntimeOptions {
  oxap?: import('./query-runner.ts').OxapQueryRuntime;
  mcpOAuthProxy?: QueryOptionsBuilderContext['mcpOAuthProxy'];
  nightlyOperationServer?: () => McpHttpServerConfig;
  getGithubToken?(): Promise<string | null>;
  operationRegistryProvider?: () => OperationRegistry | undefined;
  callerScopeResolver?: CallerScopeResolver;
  spaceScopeResolver?: SessionScopeResolver;
  autoReplayPendingMessages?: boolean;

  loginRecovery?: {
    refresh(
      providerId: string
    ): Promise<import('../credentials/oauth-refresh-scheduler.ts').RefreshNowOutcome>;
    refreshState(
      providerId: string
    ): import('../credentials/oauth-refresh-scheduler.ts').ProviderRefreshClock;
    needsLoginAt(providerId: string): number | null;
    setNeedsLogin(providerId: string, at: number | null): void;
    onCredentialsWritten(callback: (providerId: string) => void): () => void;
  };

  hardReset?: (
    session: AgentSession,
    options: { restartQuery: boolean }
  ) => Promise<{ success: boolean; error?: string }>;
}

import {
  isSDKResultSuccess,
  isSDKSessionStateChangedMessage,
} from '@hyperneo/shared/sdk/type-guards';
import {
  getSessionContextModelInfo,
  initializeModels,
  getModelInfo,
  resolveModelAlias,
  resolveSessionContextModelInfo,
  refreshModels,
} from '../model-service.ts';
import { getProviderService } from '../provider-service.ts';
import { CustomEndpointProvider } from '../providers/custom-endpoint-provider.ts';
import {
  getProviderRegistry,
  initializeProviders,
  isBuiltInProviderId,
  waitForOptionalProviderRegistration,
} from '../providers/factory.js';
import {
  claimProviderFailureNotice,
  recordClassifiedProviderFailure,
} from '../providers/provider-failure-store.ts';
import { type ProviderRegistry, resolveAvailableQueryProvider } from '../providers/registry.ts';
import {
  isProviderOn,
  NO_PROVIDER_RETRY_MS,
  planSessionProvider,
} from '../session/session-provider-plan.ts';
import {
  AskUserQuestionHandler,
  type AskUserQuestionHandlerContext,
} from './ask-user-question-handler.ts';
import {
  runContextBudgetReevaluation,
  type DesktopContextBudget,
} from './context-budget-enforcement.ts';
import { ContextTracker } from './context-tracker.ts';
import {
  EventSubscriptionSetup,
  type EventSubscriptionSetupContext,
} from './event-subscription-setup.ts';
import { sessionFallbackChain } from './fallback-recovery.ts';
import {
  canSwitchToDesktopModel,
  liveDesktopModelSources,
} from '../session/desktop-model-chain.ts';
import { frontSessionId } from '../neo/front-mode.ts';
import { NeoRepository } from '../../storage/repositories/neo-repository.ts';
import type { IdleOwnerScope } from './idle-waiter-admission-pipeline.ts';
import { InterruptHandler, type InterruptHandlerContext } from './interrupt-handler.ts';
import type { LimitRetryHint } from './limit-error-classifier.ts';
import { LimitErrorLlmClassifier } from './limit-error-llm-classifier.ts';
import {
  acquireContextClearBoundary,
  admitAcrossContextClearBoundary,
  type ContextClearBoundaryOwner,
  type DeliveryOutcome,
  type DriveTurnOutcome,
  DeliveryEnqueueRejectedError,
  deliverMessage,
  deliveryConsumptionTimeoutOrDefault,
  flattenDeliveryText,
  LOGIN_HOLD_PARK_MS,
  MANUAL_RECOVERY_PARK_MS,
  MESSAGE_DELIVERY_PARK_MS,
  type MessageDeliveryAttemptObserver,
  MessageDeliveryRecoverableTurnError,
  MessageDeliveryTerminalTurnError,
  signalDeliveryConsumed,
  throwIfDeliveryAborted,
  waitForDeliveryAbort,
  withSessionLock,
} from './message-delivery.ts';
import { deliveryMetrics } from './message-delivery-metrics.ts';
import { AUTO_COMPACT_COMMAND, parseAutoCompactCommand } from './auto-compact-command.ts';
import { decideReconcileAdmission, selectStrandedDeliveries } from './message-delivery-pipeline.ts';
import { MessageQueue } from './message-queue.ts';
import {
  ModelSwitchHandler,
  type ModelSwitchHandlerContext,
  type ModelSwitchResult,
  modelSwitchTiming,
  type RuntimeSettingsCommit,
} from './model-switch-handler.ts';
import { ProcessingStateManager } from './processing-state-manager.ts';
import { QueryAttemptRegistry, type QueryAttemptToken } from './query-attempt-token.ts';
import {
  QueryLifecycleManager,
  type QueryLifecycleManagerContext,
} from './query-lifecycle-manager.ts';
import type { QueryLike } from './query-like.ts';
import { QueryModeHandler, type QueryModeHandlerContext } from './query-mode-handler.ts';
import {
  liveThinkingUpdate,
  QueryOptionsBuilder,
  type QueryOptionsBuilderContext,
} from './query-options-builder.ts';
import { setKeyBridgeThinkingOff } from '../providers/provider-key-bridge.ts';
import { QueryRunner, type QueryRunnerContext, type TrackedAgentProcess } from './query-runner.ts';
import type { ReceivedHumanInputsSource } from './question-input-origin.ts';
import { RateLimitWatchdog } from './rate-limit-watchdog.ts';
import { selectStaleSubmittedDeliveries } from './reconciler-sweep.ts';
import { RewindHandler, type RewindHandlerContext, type RewindPoint } from './rewind-handler.ts';
import {
  boundedDeliveryGate,
  resultNetworkOutage,
  SDKMessageHandler,
  type SDKMessageHandlerContext,
  type SuppressedResultOutcome,
} from './sdk-message-handler.ts';
import { SDKRuntimeConfig, type SDKRuntimeConfigContext } from './sdk-runtime-config.ts';
import {
  SessionConfigHandler,
  type SessionConfigHandlerContext,
} from './session-config-handler.ts';
import { SlashCommandManager, type SlashCommandManagerContext } from './slash-command-manager.ts';
import {
  advanceTaskNotificationRequeryEpisode,
  buildTaskNotificationRequeryEscalationEvent,
  TASK_NOTIFICATION_REQUERY_CONTINUE_MESSAGE,
  TASK_NOTIFICATION_REQUERY_MAX_ATTEMPTS,
  type TaskNotificationRequeryDecision,
  type TaskNotificationRequeryEpisode,
  type TaskNotificationRequerySignal,
  taskNotificationRequeryDelayMs,
} from './task-notification-requery.ts';

export class AgentSession
  implements
    RewindHandlerContext,
    InterruptHandlerContext,
    SDKRuntimeConfigContext,
    QueryModeHandlerContext,
    SlashCommandManagerContext,
    ModelSwitchHandlerContext,
    QueryRunnerContext,
    SDKMessageHandlerContext,
    QueryLifecycleManagerContext,
    AskUserQuestionHandlerContext,
    QueryOptionsBuilderContext,
    EventSubscriptionSetupContext,
    SessionConfigHandlerContext
{
  readonly messageQueue: MessageQueue;
  readonly stateManager: ProcessingStateManager;
  readonly contextTracker: ContextTracker;
  readonly messageHandler: SDKMessageHandler;
  readonly lifecycleManager: QueryLifecycleManager;
  readonly modelSwitchHandler: ModelSwitchHandler;
  readonly askUserQuestionHandler: AskUserQuestionHandler;
  private operationMcpServer?: ReturnType<typeof createOperationMcpServer>;
  private operationMcpServerKey?: string;

  private operationRegistryProvider?: () => OperationRegistry | undefined;
  private callerScopeResolver: CallerScopeResolver = PLAIN_SESSION_SCOPE;
  private defaultOperationRegistry?: OperationRegistry;
  private spaceScopeResolver: SessionScopeResolver = NO_SESSION_SCOPE;
  private attachedCapabilities: readonly AuthoredCapabilityContribution[] = [];

  setSpaceScopeResolver(resolver: SessionScopeResolver): void {
    this.spaceScopeResolver = resolver;
  }

  setAttachedCapabilities(capabilities: readonly AuthoredCapabilityContribution[]): void {
    this.attachedCapabilities = capabilities;
  }

  getGithubToken(): Promise<string | null> {
    return this.runtimeOptions.getGithubToken?.() ?? Promise.resolve(null);
  }

  async getSpaceBriefing(): Promise<string | undefined> {
    const scope = this.spaceScopeResolver(this.session.id);
    if (!scope) return undefined;
    return assembleSessionBriefing({
      scope: [scope],
      capabilities: [
        await this.getOperationsCapabilityContribution(),
        ...this.attachedCapabilities,
      ],
    }).text;
  }

  setOperationRegistryProvider(provider: OperationRegistryProvider): void {
    this.operationRegistryProvider = provider;
  }

  ensureOperationRegistryProvider(provider: OperationRegistryProvider): void {
    this.operationRegistryProvider ??= provider;
  }

  setCallerScopeResolver(resolver: CallerScopeResolver): void {
    this.callerScopeResolver = resolver;
  }

  private resolveOperationRegistry(): OperationRegistry {
    return (
      this.operationRegistryProvider?.() ??
      (this.defaultOperationRegistry ??= createDatabaseOperationCatalog(this.db))
    );
  }

  private desktopTurn?: DesktopTurn;

  getNightlyOperationMcpServer(): McpHttpServerConfig {
    const server = this.runtimeOptions.nightlyOperationServer?.();
    if (!server) throw new Error('The nightly session has no active scoped operations grant.');
    return server;
  }

  async getOperationMcpServer(
    inputOrigin?: () => { messageId: string } | null,
    desktopTurn?: () => DesktopTurn | null,
    receivedHumanInputs?: ReceivedHumanInputsSource
  ): Promise<ReturnType<typeof createOperationMcpServer>> {
    const registration = await this.getOperationMcpRegistration(
      inputOrigin,
      desktopTurn,
      receivedHumanInputs
    );
    const descriptionRole = registration[3];
    const descriptionKey =
      descriptionRole === 'neo'
        ? JSON.stringify([descriptionRole, enabledOperationPacks(this.resolveOperationRegistry())])
        : descriptionRole;
    const scoped = inputOrigin || desktopTurn || receivedHumanInputs;
    if (!scoped && this.operationMcpServer && this.operationMcpServerKey === descriptionKey)
      return this.operationMcpServer;
    const server = createOperationMcpServer(...registration);
    if (!scoped) {
      this.operationMcpServer = server;
      this.operationMcpServerKey = descriptionKey;
    }
    return server;
  }

  async getOperationMcpRegistration(
    inputOrigin?: () => { messageId: string } | null,
    desktopTurn?: () => DesktopTurn | null,
    receivedHumanInputs?: ReceivedHumanInputsSource
  ): Promise<Parameters<typeof createOperationMcpServer>> {
    if (this.session.id.startsWith(NEO_NIGHTLY_PREFIX))
      throw new Error('Nightly operations require a scoped grant.');
    const profile = this.session.config.toolProfile;
    const role = this.operationCallerIdentity().role;
    const reportTarget = async () =>
      selectTodoWorkerReportTarget(
        await gatewayFor(this.operationDatabase).run(desktopTodosRead, { worker: this.session.id })
      );
    const descriptionRole =
      profile === 'desktop'
        ? 'desktop'
        : role !== 'neo' && (profile === 'worker' || (await reportTarget()))
          ? 'worker'
          : role;
    return [
      () => this.resolveOperationRegistry(),
      (operation) => {
        const turn =
          operation === 'desktop.call' && desktopTurn
            ? this.isInterruptInProgress()
              ? null
              : desktopTurn()
            : undefined;
        if (turn) this.desktopTurn = turn;
        return {
          ...this.operationCallerIdentity(),
          consumedInputId: inputOrigin?.()?.messageId,
          consumedInputIds: receivedHumanInputs?.(),
          desktopTurn: turn,
        };
      },
      this.recordOperationRefusal,
      descriptionRole,
      descriptionRole === 'desktop' || descriptionRole === 'worker' ? reportTarget : undefined,
      () => {
        const provider = getProviderRegistry().get(this.providerId());
        return provider instanceof CustomEndpointProvider && provider.collapseDesktopObservations;
      },
      descriptionRole === 'desktop'
        ? (await readDesktopAppBuild(getDataDir()))?.driverTools
        : undefined,
    ];
  }

  private get operationDatabase() {
    return this.db.getDatabase();
  }

  private readonly recordOperationRefusal = (refusal: OperationRefusal) =>
    gatewayFor(this.operationDatabase).run(recordOperationRefusal, {
      refusal,
      sessionId: this.session.id,
      at: Date.now(),
    });

  async getOperationsCapabilityContribution(): Promise<AuthoredCapabilityContribution> {
    return operationsCapabilityContribution(
      await this.getOperationMcpServer(),
      this.resolveOperationRegistry(),
      { ...this.operationCallerIdentity(), source: 'mcp' }
    );
  }

  private operationCallerIdentity() {
    return {
      ...resolveCallerIdentity(this.callerScopeResolver, this.session.id),
      profile: this.session.config.toolProfile,
    };
  }

  private desktopHandoffPhase?: 'ready' | 'running';

  readonly optionsBuilder: QueryOptionsBuilder;
  readonly attemptTokens = new QueryAttemptRegistry();

  private queryRunner: QueryRunner;
  readonly interruptHandler: InterruptHandler;
  private interruptRequests = 0;
  private sdkRuntimeConfig: SDKRuntimeConfig;
  private eventSubscriptionSetup: EventSubscriptionSetup;
  readonly queryModeHandler: QueryModeHandler;
  private slashCommandManager: SlashCommandManager;

  private rewindHandler: RewindHandler;

  private sessionConfigHandler: SessionConfigHandler;

  private rateLimitWatchdog: RateLimitWatchdog;
  private networkPause: NetworkOutagePause;
  private loginRecovery: ReturnType<typeof createLoginRecovery> | null = null;
  private loginUnsubscribes: Array<() => void> = [];
  private authRejected = false;
  private loginRetriedInTurn = false;
  private restoredHold: { reason: RateLimitHoldReason; since: number } | null = null;
  private loginRetryPromptUuid: string | null = null;
  private loginAttemptEpoch: number | null = null;
  private interruptedAt = 0;

  queryObject: QueryLike | null = null;
  private queryPromiseValue: Promise<void> | null = null;
  private queryLiveness: { promise: Promise<void>; isLive: () => boolean } | null = null;
  get queryPromise(): Promise<void> | null {
    return this.queryPromiseValue;
  }
  set queryPromise(next: Promise<void> | null) {
    this.queryPromiseValue = next;
    if (!next) {
      this.queryLiveness = null;
      return;
    }
    let live = true;
    next.then(
      () => {
        live = false;
      },
      () => {
        live = false;
      }
    );
    this.queryLiveness = { promise: next, isLive: () => live };
  }
  hasLiveQuery(): boolean {
    const tracked = this.queryLiveness;
    if (!tracked || this.queryPromiseValue !== tracked.promise) return false;
    return tracked.isLive();
  }
  private _queryGeneration = 0;
  queryAbortController: AbortController | null = null;
  firstMessageReceived = false;
  startupTimeoutTimer: ReturnType<typeof setTimeout> | null = null;

  private lastTerminalError: { error: StructuredError; at: number } | null = null;

  private taskNotificationRequeryEpisode: TaskNotificationRequeryEpisode | null = null;
  private taskNotificationRequeryEpisodeWrites: Promise<void> = Promise.resolve();
  private taskNotificationRequeryExhausted = false;
  private taskNotificationRequeryTimer: ReturnType<typeof setTimeout> | null = null;
  private taskNotificationRequeryPending = false;
  private taskNotificationRequeryPendingDelayMs: number | null = null;
  private taskNotificationRequeryInterruptionGeneration: number | null = null;
  private taskNotificationRequerySuppressedGeneration: number | null = null;
  private taskNotificationRequeryContinueMessageId: string | null = null;
  private taskNotificationRequeryEpisodeToken = 0;
  private taskNotificationRequeryAwaitingSdkIdle = false;
  private taskNotificationRequeryBusyInterruptGeneration: number | null = null;
  private taskNotificationRequeryObservingResultDepth = 0;

  private outstandingToolUseIds = new Set<string>();

  private readonly deliveryErrorSubs: Array<() => void> = [];
  processExitedPromise: Promise<void> | null = null;
  private trackedAgentProcesses = new Map<number, TrackedAgentProcess>();
  private agentChildRepo: AgentChildProcessRepository | null = null;
  private trackedAgentProcessExitPromises = new Map<number, Promise<void>>();
  private noPidAgentProcesses: NoPidTrackedProcess[] = [];
  private recentlyExitedAgentRootPids = new Map<number, number>();
  private forceKillTimers = new Map<number, ReturnType<typeof setTimeout>>();

  private _isCleaningUp = false;
  private pendingResumeSessionAt: string | undefined;

  private desktopBudget: DesktopContextBudget = { noticed: false, gated: false };
  private contextBudgetReevaluationQueue: Promise<void> = Promise.resolve();
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private reconcilerProvisioned = false;
  pendingRestartReason: 'settings.local.json' | null = null;
  private initialPendingReplayScheduled = false;
  private clearConfirmTimeoutMs = CLEAR_CONFIRM_TIMEOUT_MS;

  readonly errorManager: ErrorManager;
  settingsManager: SettingsManager;
  readonly logger: Logger;

  onMissingWorkflowMcpServers?: (session: AgentSession, missing: string[]) => Promise<void>;

  onMissingMemberSpaceMcpServers?: (sessionId: string, missing: string[]) => Promise<void>;

  suppressDeferredReplay?: (sessionId: string) => void;

  slotResetsContext?: () => boolean;

  renderPendingDigest?: (
    sessionId: string,
    taskId?: string
  ) => Promise<
    import('../messaging/render-pending-digest-pipeline.ts').RenderPendingDigestOutcome | null
  >;

  get mcpEnablementRepo(): import('../../storage/repositories/mcp-enablement-repository.ts').McpEnablementRepository {
    return this.db.mcpEnablement;
  }

  get oxap(): import('./query-runner.ts').OxapQueryRuntime | undefined {
    return this.runtimeOptions.oxap;
  }

  constructor(
    readonly session: Session,
    readonly db: Database,
    readonly messageHub: MessageHub,
    readonly internalEventBus: InternalEventBus<DaemonInternalEventMap>,
    private getApiKey: () => Promise<string | null>,
    readonly skillsManager?: import('../skills-manager.ts').SkillsManager,
    readonly appMcpServerRepo?: import('../../storage/repositories/app-mcp-server-repository.ts').AppMcpServerRepository,
    public skillOverrides?: SkillEnablementOverride[],
    public toolGuards?: DeclarativeToolGuard[],
    private readonly runtimeOptions: AgentSessionRuntimeOptions = {}
  ) {
    this.operationRegistryProvider = runtimeOptions.operationRegistryProvider;
    this.callerScopeResolver = runtimeOptions.callerScopeResolver ?? PLAIN_SESSION_SCOPE;
    this.spaceScopeResolver = runtimeOptions.spaceScopeResolver ?? NO_SESSION_SCOPE;
    this.errorManager = new ErrorManager(this.messageHub, this.internalEventBus);
    this.logger = new Logger(`AgentSession ${session.id}`);

    this.deliveryErrorSubs.push(
      this.internalEventBus.subscribe(
        'session.errorObserved',
        (data) => {
          if (data.sessionId !== this.session.id) return;
          const details = data.details as StructuredError | undefined;
          if (!details) return;
          this.lastTerminalError = { error: details, at: Date.now() };
        },
        { subscriberName: 'AgentSession.deliveryTurnError' }
      )
    );
    this.deliveryErrorSubs.push(
      this.internalEventBus.subscribe(
        'session.errorClear',
        (data) => {
          if (data.sessionId !== this.session.id) return;
          this.lastTerminalError = null;
        },
        { subscriberName: 'AgentSession.deliveryTurnErrorClear' }
      )
    );
    this.deliveryErrorSubs.push(
      this.internalEventBus.subscribe(
        'sdk.toolUse.created',
        (data) => {
          if (data.sessionId !== this.session.id) return;
          this.outstandingToolUseIds.add(data.toolUseId);
        },
        { subscriberName: 'AgentSession.stallWatchdogToolUse' }
      )
    );
    this.deliveryErrorSubs.push(
      this.internalEventBus.subscribe(
        'sdk.toolUse.consumed',
        (data) => {
          if (data.sessionId !== this.session.id) return;
          this.outstandingToolUseIds.delete(data.toolUseId);
        },
        { subscriberName: 'AgentSession.stallWatchdogToolResult' }
      )
    );

    this.taskNotificationRequeryEpisode = session.metadata.taskNotificationRequeryEpisode ?? null;
    this.taskNotificationRequeryExhausted =
      this.taskNotificationRequeryEpisode !== null &&
      !this.taskNotificationRequeryEpisode.closed &&
      this.taskNotificationRequeryEpisode.escalation !== 'none';
    this.taskNotificationRequeryEpisodeToken = this.taskNotificationRequeryEpisode?.episode ?? 0;

    const isThisRunRequeryEpisodeEvent = (data: { spaceId: string; runId: string }) => {
      if (data.spaceId !== this.session.context?.spaceId) return false;
      const boundRunId = this.db.spaceSessions?.workflowRunIdForSession(this.session.id);
      return boundRunId !== undefined && data.runId === boundRunId;
    };
    const isThisTaskRequeryEpisodeEvent = (taskId: string | undefined) => {
      const sessionTaskId = this.session.context?.taskId;
      if (!sessionTaskId || !taskId) return false;
      return taskId === sessionTaskId;
    };
    this.deliveryErrorSubs.push(
      this.internalEventBus.subscribe(
        'space.workflowRun.retry',
        (data) => {
          if (!isThisTaskRequeryEpisodeEvent(data.taskId)) return;
          this.closeTaskNotificationRequeryEpisode();
        },
        { subscriberName: 'AgentSession.requeryEpisodeRunRetry' }
      )
    );
    this.deliveryErrorSubs.push(
      this.internalEventBus.subscribe(
        'space.workflowRun.completed',
        (data) => {
          if (!isThisRunRequeryEpisodeEvent(data)) return;
          this.closeTaskNotificationRequeryEpisode();
        },
        { subscriberName: 'AgentSession.requeryEpisodeRunCompleted' }
      )
    );
    this.deliveryErrorSubs.push(
      this.internalEventBus.subscribe(
        'space.task.updated',
        (data) => {
          if (!isThisTaskRequeryEpisodeEvent(data.taskId)) return;
          const status = data.task?.status;
          if (status !== 'done' && status !== 'cancelled' && status !== 'stopped') return;
          this.closeTaskNotificationRequeryEpisode();
        },
        { subscriberName: 'AgentSession.requeryEpisodeTaskTransition' }
      )
    );
    this.deliveryErrorSubs.push(
      this.internalEventBus.subscribe(
        'space.workflowRun.reopened',
        (data) => {
          if (!isThisRunRequeryEpisodeEvent(data)) return;
          this.closeTaskNotificationRequeryEpisode();
        },
        { subscriberName: 'AgentSession.requeryEpisodeRunReopened' }
      )
    );
    this.deliveryErrorSubs.push(
      this.internalEventBus.subscribe(
        'message.persisted',
        (data) => {
          if (data.sessionId !== this.session.id) return;
          this.closeTaskNotificationRequeryEpisode();
        },
        { subscriberName: 'AgentSession.requeryEpisodeHumanRetry' }
      )
    );
    this.settingsManager = new SettingsManager(
      this.db,
      this.session.worktree?.worktreePath ?? this.session.workspacePath ?? undefined
    );

    this.messageQueue = new MessageQueue();
    this.stateManager = new ProcessingStateManager(session.id, internalEventBus, db);
    this.contextTracker = new ContextTracker(session.id, (contextInfo: ContextInfo) => {
      this.session.metadata.lastContextInfo = contextInfo;
      this.db
        .updateSession(this.session.id, { metadata: this.session.metadata })
        .catch((error) => this.logger.error('Failed to persist context info:', error));
    });

    this.messageHandler = new SDKMessageHandler(this);

    this.lifecycleManager = new QueryLifecycleManager(this);

    this.modelSwitchHandler = new ModelSwitchHandler(this);

    this.askUserQuestionHandler = new AskUserQuestionHandler(this);

    this.optionsBuilder = new QueryOptionsBuilder(this);

    this.queryRunner = new QueryRunner(this);

    this.interruptHandler = new InterruptHandler(this);

    this.sdkRuntimeConfig = new SDKRuntimeConfig(this);

    this.queryModeHandler = new QueryModeHandler(this);

    this.slashCommandManager = new SlashCommandManager(this);

    this.rewindHandler = new RewindHandler(this);

    this.sessionConfigHandler = new SessionConfigHandler(this);

    this.rateLimitWatchdog = new RateLimitWatchdog(session.id, this.stateManager, {
      initialModelLimits: this.session.metadata.modelLimits,
      persistModelLimits: (limits) => {
        this.session.metadata.modelLimits = Object.keys(limits).length ? limits : undefined;
        return this.db
          .updateSession(this.session.id, { metadata: this.session.metadata })
          .catch((error) => this.logger.error('Failed to persist model limits:', error));
      },
      getCurrentModel: () => ({
        provider: (this.session.config.provider as string | undefined) ?? 'anthropic',
        model: this.session.config.model ?? 'sonnet',
      }),
      resolveChain: async () => {
        const gs = this.settingsManager.getGlobalSettings();
        const provider = (this.session.config.provider as string | undefined) ?? 'anthropic';
        const rawModel = this.session.config.model ?? 'sonnet';
        const info = await getModelInfo(rawModel, 'global', provider).catch(() => null);
        const conversationId = new NeoRepository(this.db.getDatabase()).readConversationId();
        return sessionFallbackChain(
          {
            sessionId: this.session.id,
            frontSessionId: conversationId ? frontSessionId(conversationId) : null,
          },
          gs,
          { provider, model: info?.id ?? rawModel, alias: info?.alias }
        );
      },
      desktopChain: () => this.desktopControlChain(),
      isEntryAvailable: async (entry) => {
        if (this.desktopControlChain())
          return canSwitchToDesktopModel(
            entry,
            this.settingsManager.getGlobalSettings().customEndpoints,
            liveDesktopModelSources((id) => this.db.providers.getProviderByProviderId(id))
          );
        try {
          const reg = getProviderRegistry();
          const p = reg.detectProviderForModel(entry.model, entry.provider);
          if (!p) return false;
          return await Promise.resolve(p.isAvailable());
        } catch {
          return false;
        }
      },
      switchAndRetry: (lastUserMessage, entry, episodeGeneration, queryGeneration) =>
        this.switchAndRetryForFallback(lastUserMessage, entry, episodeGeneration, queryGeneration),
      resolveModelId: async (provider, model) => this.resolveModelIdOrDefault(provider, model),
      getQueryGeneration: () => this.getQueryGeneration(),
      notifyPause: (payload) => {
        this.internalEventBus.publish('session.rate_limit_pause', {
          sessionId: this.session.id,
          kind: payload.kind,
          resetAt: payload.resetAt,
          reason: payload.reason,
        });
      },
      notifyResume: () => {
        this.internalEventBus.publish('session.rate_limit_resume', {
          sessionId: this.session.id,
        });
      },
      classifyUnknownLimit: (rawText: string) =>
        new LimitErrorLlmClassifier(this.session.id, {
          providerService: getProviderService(),
          excludeProvider: (this.session.config.provider as string | undefined) ?? 'anthropic',
        }).classifyWithTimeout(rawText),
    });
    this.rateLimitWatchdog.setRetryCallback(
      async (lastUserMessage, switchTo, episodeGeneration, queryGeneration) => {
        if (switchTo) {
          return await this.switchAndRetryForFallback(
            lastUserMessage,
            switchTo,
            episodeGeneration,
            queryGeneration
          );
        }
        return await this.executeRateLimitAutoRetry(
          lastUserMessage,
          episodeGeneration,
          queryGeneration
        );
      }
    );

    this.networkPause = new NetworkOutagePause({
      now: () => Date.now(),
      probe: (host) => (host ? probeProviderUrl(`https://${host}/`) : this.providerReachable()),
      schedule: (run, delayMs) => {
        const timer = setTimeout(run, delayMs);
        timer.unref?.();
        return () => clearTimeout(timer);
      },
      isHeld: () => this.stateManager.getState().status === 'rate_limit_cooldown',
      hold: (retryAt, prompt) =>
        this.stateManager.setRateLimitCooldown({
          retryCount: 0,
          maxRetries: 0,
          retryAt,
          reason: 'network',
          ...this.takeRestoredSince('network'),
          ...(prompt ? { messageId: prompt.uuid, heldPrompt: prompt } : {}),
        }),
      notice: async (text) => {
        await this.queryRunner.displayErrorAsAssistantMessage(text);
      },
      popup: async (errorText) => {
        await this.errorManager.handleError(
          this.session.id,
          new Error(errorText),
          ErrorCategory.CONNECTION,
          NETWORK_OUTAGE_NOTICE,
          this.stateManager.getState()
        );
      },
      resume: async (prompt) => {
        await this.stateManager.setIdle(prompt ? { suppressDeliveryWaiters: true } : undefined);
        if (prompt)
          await this.lifecycleManager.startQueryAndEnqueue(prompt.uuid, prompt.content, undefined, {
            prepend: true,
          });
      },
      log: (line) => this.logger.info(line),
    });

    this.loginRecovery = this.createLoginRecoveryPort();
    const loginPort = this.runtimeOptions.loginRecovery;
    if (loginPort) {
      this.loginUnsubscribes.push(
        loginPort.onCredentialsWritten((providerId) => {
          if (providerId !== this.providerId()) return;
          void this.onCredentialsWritten(providerId).catch((error: unknown) =>
            this.logger.warn(`Resuming a login hold failed: ${String(error)}`)
          );
        })
      );
    }

    this.eventSubscriptionSetup = new EventSubscriptionSetup(this);

    this.stateManager.setOnIdleCallback(async (owner) => {
      if (this.session.metadata?.pendingHandoff) return;
      const appliedConfig = await this.sessionConfigHandler.applyPendingAutoCompactPercent();
      const restartedForSettings = await this.lifecycleManager.executeDeferredRestartIfPending();
      const switched =
        !this.modelSwitchBusy &&
        (await this.queueModelSwitch(() => this.applyPendingModelSwitch()));
      const restarted = appliedConfig || restartedForSettings || switched;
      this.flushPendingTaskNotificationRequery();
      const reconcileOwner = restarted ? this.stateManager.getCurrentIdleOwner() : owner;
      void this.reconcileStrandedDeliveries(reconcileOwner);
    });

    if (session.metadata?.lastContextInfo) {
      this.contextTracker.restoreFromMetadata(session.metadata.lastContextInfo);
      void this.reevaluateContextBudgetAfterModelSwitch();
    }
    this.stateManager.restoreFromDatabase();
    if (session.metadata?.pendingModelSwitch)
      void this.setPendingModelSwitch(undefined).catch((error) => {
        this.logger.warn('Clearing a stale pending model switch failed:', error);
      });
    this.armPersistedRateLimitCooldown();

    this.eventSubscriptionSetup.setup();

    if (this.runtimeOptions.autoReplayPendingMessages ?? true) {
      if (session.metadata?.pendingHandoff) {
        this.finishDesktopHandoff();
      } else {
        this.scheduleInitialPendingMessageReplay();
        void this.reconcileStrandedDeliveries();
      }
    }

    if (
      this.taskNotificationRequeryEpisode &&
      !this.taskNotificationRequeryEpisode.closed &&
      this.taskNotificationRequeryEpisode.escalation === 'pending'
    ) {
      void this.escalateTaskNotificationRequeryExhaustion();
    }

    this.reconcilerProvisioned = this.runtimeOptions.autoReplayPendingMessages ?? true;
    this.reconcileTimer = setInterval(() => {
      if (!this.reconcilerProvisioned) return;
      void runLagPhase('timer:stranded_deliveries', () => this.reconcileStrandedDeliveries());
    }, SESSION_RECONCILE_INTERVAL_MS);
    if (typeof this.reconcileTimer.unref === 'function') {
      this.reconcileTimer.unref();
    }
  }

  static async fromInit(
    init: AgentSessionInit,
    db: Database,
    messageHub: MessageHub,
    internalEventBus: InternalEventBus<DaemonInternalEventMap>,
    getApiKey: () => Promise<string | null>,
    defaultModel: string,
    skillsManager?: import('../skills-manager.ts').SkillsManager,
    appMcpServerRepo?: import('../../storage/repositories/app-mcp-server-repository.ts').AppMcpServerRepository
  ): Promise<AgentSession> {
    init = canonicalThinkingLevel(init, storedThinking);
    let session = db.getSession(init.sessionId);

    if (!session) {
      session = AgentSession.createSessionFromInit(init, defaultModel);
      await db.createSession(session, { initialSkillOverrides: init.skillOverrides });
    } else {
      const updates: Partial<Session> = {};
      let hasUpdates = false;

      if (init.workspacePath && session.workspacePath !== init.workspacePath) {
        updates.workspacePath = init.workspacePath;
        session = { ...session, workspacePath: init.workspacePath };
        hasUpdates = true;
      }

      if (init.type && session.type !== init.type) {
        updates.type = init.type;
        session = { ...session, type: init.type };
        hasUpdates = true;
      }

      if (
        init.context &&
        JSON.stringify(session.context ?? null) !== JSON.stringify(init.context)
      ) {
        updates.context = init.context;
        session = { ...session, context: init.context };
        hasUpdates = true;
      }

      if (session.config.thinkingLevel !== init.thinkingLevel) {
        const nextConfig: SessionConfig = { ...session.config };
        if (init.thinkingLevel === undefined) {
          delete nextConfig.thinkingLevel;
        } else {
          nextConfig.thinkingLevel = init.thinkingLevel;
        }
        updates.config = nextConfig;
        session = { ...session, config: nextConfig };
        hasUpdates = true;
      }

      if (
        init.type === 'worker' &&
        init.agents &&
        JSON.stringify(session.config.agents ?? null) !== JSON.stringify(init.agents)
      ) {
        const nextConfig: SessionConfig = { ...session.config, agents: init.agents };
        updates.config = nextConfig;
        session = { ...session, config: nextConfig };
        hasUpdates = true;
      }

      if (init.type && init.type !== 'worker' && session.worktree) {
        updates.worktree = undefined;
        session = { ...session, worktree: undefined };
        hasUpdates = true;
      }

      if (
        init.promptProvenance &&
        JSON.stringify(session.metadata.promptProvenance ?? null) !==
          JSON.stringify(init.promptProvenance)
      ) {
        const nextMetadata: SessionMetadata = {
          ...session.metadata,
          promptProvenance: init.promptProvenance,
        };
        updates.metadata = nextMetadata;
        session = { ...session, metadata: nextMetadata };
        hasUpdates = true;
      }

      if (hasUpdates) {
        await db.updateSession(init.sessionId, updates);
      }
    }

    if (init.mcpServers) {
      session = {
        ...session,
        config: {
          ...session.config,
          mcpServers: init.mcpServers,
        },
      };
    }

    const agentSession = new AgentSession(
      session,
      db,
      messageHub,
      internalEventBus,
      getApiKey,
      skillsManager,
      appMcpServerRepo,
      init.skillOverrides,
      init.toolGuards
    );
    return agentSession;
  }

  static restore(
    sessionId: string,
    db: Database,
    messageHub: MessageHub,
    internalEventBus: InternalEventBus<DaemonInternalEventMap>,
    getApiKey: () => Promise<string | null>,
    skillsManager?: import('../skills-manager.ts').SkillsManager,
    appMcpServerRepo?: import('../../storage/repositories/app-mcp-server-repository.ts').AppMcpServerRepository,
    options?: AgentSessionRuntimeOptions
  ): AgentSession | null {
    const session = db.getSession(sessionId);
    if (!session) return null;

    const agentSession = new AgentSession(
      session,
      db,
      messageHub,
      internalEventBus,
      getApiKey,
      skillsManager,
      appMcpServerRepo,
      undefined,
      session.config.toolGuards,
      options
    );
    return agentSession;
  }

  static createSessionFromInit(init: AgentSessionInit, defaultModel: string): Session {
    const now = new Date().toISOString();
    const type = init.type ?? 'worker';
    const features = init.features ?? WORKER_FEATURES;

    const config: SessionConfig = {
      model: init.model ?? defaultModel,
      provider: init.provider as Provider | undefined,
      thinkingLevel: canonicalThinkingLevel(init, storedThinking).thinkingLevel,
      maxTokens: 4096,
      temperature: 1.0,
      systemPrompt: init.systemPrompt,
      features,
      tools: type !== 'worker' ? { useClaudeCodePreset: false } : undefined,
      coordinatorMode: init.coordinatorMode,
      agent: init.agent,
      agents: init.agents,
      sdkToolsPreset: init.sdkToolsPreset,
      allowedTools: init.allowedTools,
      disallowedTools: init.disallowedTools,
      toolGuards: init.toolGuards,
      settingSources: init.settingSources,
    };

    const metadata: SessionMetadata = {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
      titleGenerated: Boolean(init.title),
      ...(init.promptProvenance ? { promptProvenance: init.promptProvenance } : {}),
    };

    return {
      id: init.sessionId,
      title: init.title ?? 'New Session',
      workspacePath: init.workspacePath,
      createdAt: now,
      lastActiveAt: now,
      status: 'active',
      config,
      metadata,
      type,
      context: init.context,
    };
  }

  async startStreamingQuery(): Promise<void> {
    if (this.session.status === 'archived' || this.session.status === 'ended') {
      throw new Error(
        `Session ${this.session.id} is ${this.session.status}; refusing to start the query`
      );
    }
    const startGuard = this.db.spaceSessions?.queryStartGuard(() => this.session);
    const rawProviderId = this.session.config.provider as string | undefined;
    const normalizedProviderId = rawProviderId?.trim() || undefined;
    if (rawProviderId !== normalizedProviderId) {
      this.session.config.provider = normalizedProviderId as Session['config']['provider'];
      try {
        await this.db.updateSession(this.session.id, { config: { ...this.session.config } });
      } catch {}
    }
    if (startGuard) await this.queryRunner.start(startGuard);
    else await this.queryRunner.start();
  }

  private takeRestoredSince(reason: RateLimitHoldReason): { since?: number } {
    const restored = this.restoredHold;
    if (restored?.reason !== reason) return {};
    this.restoredHold = null;
    return { since: restored.since };
  }

  private armPersistedRateLimitCooldown(): void {
    const persistedState = this.db.getSession(this.session.id)?.processingState;
    if (!persistedState) return;
    try {
      const parsed = JSON.parse(persistedState) as {
        status?: string;
        retryAt?: unknown;
        messageId?: unknown;
        retryCount?: unknown;
        maxRetries?: unknown;
        exhaustedCycles?: unknown;
        reason?: unknown;
        since?: unknown;
        heldPrompt?: { uuid?: unknown; content?: unknown };
      };
      this.restoredHold =
        (parsed.reason === 'login' || parsed.reason === 'network') &&
        typeof parsed.since === 'number'
          ? { reason: parsed.reason, since: parsed.since }
          : null;
      if (
        parsed.status === 'rate_limit_cooldown' &&
        parsed.reason === 'login' &&
        this.loginRecovery
      ) {
        const prompt = this.persistedHeldPrompt(parsed);
        void this.loginRecovery
          .hold(this.providerId(), prompt)
          .then((held) => {
            if (!held && prompt) void this.resumeLoginPrompt(prompt);
            else if (!held) void this.stateManager.setIdle().catch(() => {});
          })
          .catch((error: unknown) =>
            this.logger.warn(`Restoring a login hold failed: ${String(error)}`)
          )
          .finally(() => {
            this.restoredHold = null;
          });
        return;
      }
      if (parsed.status === 'rate_limit_cooldown' && parsed.reason === 'network') {
        void this.networkPause
          .start(
            'network outage carried over a daemon restart',
            this.persistedHeldPrompt(parsed),
            false
          )
          .catch(() => {
            this.networkPause.stop();
            void this.stateManager.setIdle().catch(() => {});
          })
          .finally(() => {
            this.restoredHold = null;
          });
        return;
      }
      if (
        parsed.status === 'rate_limit_cooldown' &&
        typeof parsed.retryAt === 'number' &&
        parsed.retryAt > Date.now()
      ) {
        const messageId = typeof parsed.messageId === 'string' ? parsed.messageId : undefined;
        const exhaustedCycles =
          typeof parsed.exhaustedCycles === 'number' &&
          Number.isSafeInteger(parsed.exhaustedCycles) &&
          parsed.exhaustedCycles >= 0
            ? parsed.exhaustedCycles
            : 0;
        const hold: { reason?: RateLimitHoldReason; since?: number } = {
          ...(parsed.reason === 'limit' ||
          parsed.reason === 'overloaded' ||
          parsed.reason === 'server_error'
            ? { reason: parsed.reason }
            : {}),
          ...(typeof parsed.since === 'number' ? { since: parsed.since } : {}),
        };
        this.rateLimitWatchdog.armPersistedCooldown(
          parsed.retryAt,
          messageId,
          () => {
            void this.stateManager.setIdle().catch(() => {});
          },
          exhaustedCycles,
          hold
        );
        void this.stateManager
          .setRateLimitCooldown({
            retryCount: typeof parsed.retryCount === 'number' ? parsed.retryCount : 0,
            maxRetries: typeof parsed.maxRetries === 'number' ? parsed.maxRetries : 0,
            exhaustedCycles,
            retryAt: parsed.retryAt,
            ...(messageId !== undefined ? { messageId } : {}),
            ...hold,
          })
          .catch(() => {});
      }
    } catch {
      this.logger.warn('Failed to restore the persisted rate-limit cooldown.');
    }
  }

  private persistedHeldPrompt(parsed: {
    messageId?: unknown;
    heldPrompt?: { uuid?: unknown; content?: unknown };
  }): { uuid: string; content: string | MessageContent[] } | null {
    const held = parsed.heldPrompt;
    if (
      typeof held?.uuid === 'string' &&
      (typeof held.content === 'string' || Array.isArray(held.content))
    )
      return { uuid: held.uuid, content: held.content as string | MessageContent[] };
    if (typeof parsed.messageId !== 'string') return null;
    const stored = this.db
      .getSDKMessageRepo()
      .getStoredPromptsByUuid(this.session.id, parsed.messageId)[0] as
      | { message?: { content?: unknown } }
      | undefined;
    const content = stored?.message?.content as string | MessageContent[] | undefined;
    return content !== undefined ? { uuid: parsed.messageId, content } : null;
  }

  private scheduleInitialPendingMessageReplay(): void {
    if (this.initialPendingReplayScheduled) return;
    if (this.networkPause.isActive()) return;
    const restoredState = this.stateManager.getState();
    if (this.session.config.queryMode === 'manual') return;
    if (restoredState.status === 'waiting_for_input') return;
    this.initialPendingReplayScheduled = true;
    queueMicrotask(() => {
      this.replayPendingMessagesForImmediateMode().catch((error) => {
        this.logger.warn('Failed to replay pending messages after startup:', error);
      });
    });
  }

  async replayPendingMessagesForImmediateMode(
    options: { waitForPostSettlementFlush?: boolean } = {}
  ): Promise<boolean> {
    this.reconcilerProvisioned = true;
    if (this.recoverDesktopHandoff()) return true;
    return this.queryModeHandler.replayPendingMessagesForAutomaticTurnEnd(options);
  }

  async sendEnqueuedMessagesOnTurnEnd(options?: {
    pendingTaskInput?: boolean;
    skipResetCoordination?: boolean;
  }): Promise<{ replayedWork: boolean; clearedContext: boolean; replayFailed: boolean }> {
    return this.queryModeHandler.sendEnqueuedMessagesOnTurnEnd(options);
  }

  async ensureQueryStarted(signal?: AbortSignal): Promise<void> {
    await this.lifecycleManager.ensureQueryStarted(signal);
  }

  hasStaleAnthropicQuery(): boolean {
    return this.queryRunner instanceof QueryRunner && this.queryRunner.hasStaleAnthropicQuery();
  }

  async startQueryAndEnqueue(
    messageId: string,
    messageContent: string | MessageContent[],
    episodeGeneration?: number,
    options?: { prepend?: boolean; queryGeneration?: number }
  ): Promise<'started' | 'aborted'> {
    if (episodeGeneration === undefined) {
      this.rateLimitWatchdog.cancel();
      await this.resumeNetworkPauseFor(messageId);
    } else {
      this.rateLimitWatchdog.clearPendingCooldown();
    }
    return await this.lifecycleManager.startQueryAndEnqueue(
      messageId,
      messageContent,
      episodeGeneration,
      options
    );
  }

  private async resumeNetworkPauseFor(messageId: string): Promise<void> {
    if (!this.networkPause.isActive()) return;
    const held = this.networkPause.takePrompt();
    if (this.stateManager.getState().status === 'rate_limit_cooldown')
      await this.stateManager.setIdle({ suppressDeliveryWaiters: true });
    if (held && held.uuid !== messageId)
      await this.lifecycleManager.startQueryAndEnqueue(held.uuid, held.content, undefined, {
        prepend: true,
      });
  }

  async revokePendingDelivery(
    messageDbId: string,
    expectedStatus?: 'deferred',
    withdrawalJobId?: string
  ): Promise<
    { changed: false } | { changed: true; dbId: string; uuid: string; removedFromMemory: boolean }
  > {
    const result = await withSessionLock(this.session.id, async () => {
      const messages = this.db.getSDKMessageRepo();
      const result = await messages.runWrite(sdkPendingRemoval, {
        sessionId: this.session.id,
        messageDbId,
        expectedStatus,
        withdrawalJobId,
      });
      if (!result?.uuid) return { changed: false as const };

      const removedFromMemory = this.messageQueue.remove(result.uuid, true);
      await this.stateManager.clearQueuedIfOwnedBy(result.uuid);
      return {
        changed: true as const,
        dbId: result.dbId,
        uuid: result.uuid,
        removedFromMemory,
      };
    });
    this.flushPendingTaskNotificationRequery();
    return result;
  }

  async handleInterrupt(opts?: {
    preserveDeliveryJobs?: boolean;
    skipDeferredReplay?: boolean;
  }): Promise<void> {
    this.interruptRequests += 1;
    this.interruptedAt = Date.now();
    const desktopStop = this.desktopTurn?.cancel(getDataDir(), this.session.id);
    try {
      this.rateLimitWatchdog.cancel();
      this.networkPause.stop();
      this.stopLoginHold();
      this.messageHandler.cancelSuppressedResultWait();
      const yieldedContinuationId = this.taskNotificationRequeryContinueMessageId;
      if (
        yieldedContinuationId &&
        this.stateManager.getState().status === 'idle' &&
        (this.messageQueue.isRunning() || this.queryPromise)
      ) {
        await this.stateManager.setProcessing(yieldedContinuationId, 'initializing');
      }

      await this.interruptHandler.handleInterrupt(opts);
      if ((await desktopStop) === false)
        throw new Error('Desktop turn stop could not be confirmed');
    } finally {
      this.interruptRequests -= 1;
    }
    if (!opts?.skipDeferredReplay) this.recoverDesktopHandoff();
  }

  onInterruptRequested(): void {
    const status = this.stateManager.getState().status;
    if (status !== 'idle' && status !== 'interrupted') {
      this.taskNotificationRequerySuppressedGeneration = this.getQueryGeneration();
    } else if (
      this.taskNotificationRequeryAwaitingSdkIdle ||
      this.taskNotificationRequeryContinueMessageId !== null
    ) {
      this.taskNotificationRequeryBusyInterruptGeneration = this.getQueryGeneration();
    }
    this.resetTaskNotificationRequery();
  }

  isInterruptInProgress(): boolean {
    return (
      this.interruptRequests > 0 ||
      this.interruptHandler.isInterruptRequested() ||
      this.interruptHandler.getInterruptPromise() !== null
    );
  }

  async normalizeStaleInterruptedState(): Promise<void> {
    if (this.getProcessingState().status !== 'interrupted') return;
    if (this.isInterruptInProgress()) return;
    await this.stateManager.setIdle();
  }

  async humanSendFacts() {
    const stream = this.queryRunner instanceof QueryRunner ? this.queryRunner.streamFacts() : null;
    const latched =
      this.queryRunner instanceof QueryRunner && this.queryRunner.failureLatchedUntil() !== null;
    const auth = await getProviderRegistry()
      .get(this.providerId())
      ?.getAuthStatus?.()
      .catch(() => null);
    return {
      status: this.stateManager.getState().status,
      needsLoginAt: this.loginNeedsLoginAt(),
      held:
        latched ||
        this.authRejected ||
        (typeof auth?.expiresAt === 'number' && auth.expiresAt <= Date.now()) ||
        this.networkPause.isActive() ||
        this.rateLimitWatchdog.isRecoveryPending(),
      openTools: stream?.openTools.length ?? 0,
      lastActivityAt: stream?.lastActivityAt ?? Date.now(),
    };
  }

  lastInterruptAt(): number {
    return this.interruptedAt;
  }

  lastSdkOutputAt(): number {
    return this.queryRunner instanceof QueryRunner
      ? (this.queryRunner.streamFacts().lastOutputAt ?? 0)
      : Date.now();
  }

  providerId(): string {
    return (this.session.config.provider as string | undefined) ?? 'anthropic';
  }

  async providerReachable(): Promise<boolean> {
    const { getProviderService } = await import('../provider-service.ts');
    const env = await getProviderService()
      .resolveSessionProviderEnvVars(this.session)
      .catch(() => null);
    return probeProviderUrl(
      providerProbeUrl(env?.ANTHROPIC_BASE_URL?.toString(), this.providerUpstreamUrl())
    );
  }

  private providerUpstreamUrl(): string | undefined {
    try {
      return getProviderRegistry()
        .get(this.providerId())
        ?.buildSdkConfig(this.session.config.model ?? 'sonnet')
        .envVars.ANTHROPIC_BASE_URL?.toString();
    } catch {
      return undefined;
    }
  }

  async holdForNetwork(): Promise<void> {
    if (!this.networkPause.isActive())
      await this.networkPause.start('The model provider is unreachable', null);
  }

  async showNotice(text: string): Promise<void> {
    await this.queryRunner.displayErrorAsAssistantMessage(text, { markAsError: true });
  }

  async setWaiting(waiting: ProcessingWaiting): Promise<void> {
    await this.stateManager.setWaiting(waiting);
  }

  async resetQuery(options?: {
    restartQuery?: boolean;
    hardReset?: boolean;
  }): Promise<{ success: boolean; error?: string; blocked?: boolean }> {
    this.rateLimitWatchdog.cancel();
    this.networkPause.stop();
    this.stopLoginHold();
    if (options?.hardReset && this.queryRunner instanceof QueryRunner)
      await this.queryRunner.resetFailureEpisode();
    if (options?.hardReset && this.stateManager.getState().status === 'rate_limit_cooldown')
      await this.stateManager.setIdle({ suppressDeliveryWaiters: true });

    const restartQuery = options?.restartQuery ?? true;
    if (options?.hardReset && this.runtimeOptions.hardReset) {
      return await this.runtimeOptions.hardReset(this, { restartQuery });
    }

    return await this.lifecycleManager.reset({ restartAfter: restartQuery });
  }

  async clearConversationContext(boundaryOwner?: ContextClearBoundaryOwner): Promise<void> {
    const clear = () =>
      isOxapHarness(this.session.config.harness)
        ? this.clearCodexContext()
        : this.runClearConversationFlow();
    if (boundaryOwner) {
      await clear();
      return;
    }
    const owner = await acquireContextClearBoundary(this.session.id);
    try {
      await clear();
    } finally {
      owner.release();
    }
  }

  get desktopContextBudget(): DesktopContextBudget | undefined {
    return supportsDesktopHandoff(this.session) ? this.desktopBudget : undefined;
  }

  resetDesktopContextBudget(): void {
    const desktop = this.desktopContextBudget;
    if (!desktop) return;
    if (desktop.noticeId) this.messageQueue.remove(desktop.noticeId);
    this.desktopBudget = { noticed: false, gated: false };
    this.contextTracker.clearUsage();
  }

  async startFreshContext(): Promise<void> {
    if (isOxapHarness(this.session.config.harness)) {
      const owner = await acquireContextClearBoundary(this.session.id);
      try {
        await this.clearCodexContext();
      } finally {
        owner.release();
      }
      return;
    }
    const reset = await this.resetQuery({ restartQuery: false });
    if (!reset.success) await this.lifecycleManager.stop({ catchQueryErrors: true });
    await this.retirePastSdkContext();
    const desktop = this.desktopContextBudget;
    const metadata = desktop ? { ...this.session.metadata, lastContextInfo: undefined } : undefined;
    await this.db.updateSession(this.session.id, {
      sdkSessionId: undefined,
      sdkOriginPath: undefined,
      ...(metadata && { metadata }),
    });
    if (metadata) {
      this.session.metadata = metadata;
      this.resetDesktopContextBudget();
    }
    this.session.sdkSessionId = undefined;
    this.session.sdkOriginPath = undefined;
  }

  async saveDesktopHandoff(note: string) {
    return withSessionLock(this.session.id, async () => {
      const { id, sdkSessionId: sourceSdkId, metadata } = this.session;
      if (metadata?.pendingHandoff)
        return { accepted: false as const, reason: 'A handoff is already saved. End your turn.' };
      const brief = await this.db.gateway.call(desktopContextHandoffReads, 'readBrief', {
        sessionId: id,
      });
      if (!brief) {
        const desktop = this.desktopContextBudget;
        if (desktop?.gated) {
          desktop.gated = false;
          desktop.handoffUnavailable = true;
        }
        return {
          accepted: false as const,
          reason: 'The dispatched brief could not be identified. Continue in this context.',
        };
      }
      if (!sourceSdkId || this.stateManager.getState().status !== 'processing')
        return { accepted: false as const, reason: 'A handoff requires an active SDK turn.' };

      const pendingHandoff = {
        note,
        inputId: brief.inputId,
        sourceSdkId,
        resumeId: crypto.randomUUID(),
      };
      this.messageQueue.setHandoffResumeId(pendingHandoff.resumeId);
      try {
        if (
          !(await this.db.gateway.call(desktopContextHandoffWrites, 'write', {
            sessionId: id,
            handoff: pendingHandoff,
          }))
        )
          throw new Error('Could not save the desktop handoff.');
      } catch (error) {
        this.messageQueue.setHandoffResumeId();
        throw error;
      }
      this.session.metadata.pendingHandoff = pendingHandoff;
      return {
        accepted: true as const,
        message: 'Saved. End your turn now; you will continue in a fresh context.',
      };
    });
  }

  private recoverDesktopHandoff(): boolean {
    if (!this.session.metadata?.pendingHandoff) return false;
    if (this.desktopHandoffPhase === 'running' || this.isCleaningUp()) return true;
    const status = this.stateManager.getState().status;
    const betweenTurns =
      status === 'idle' ||
      status === 'interrupted' ||
      (status === 'queued' && !this.isQueryActiveOrStarting());
    if (!this.isInterruptInProgress() && (this.desktopHandoffPhase === 'ready' || betweenTurns))
      this.finishDesktopHandoff();
    return true;
  }

  finishDesktopHandoff(): boolean {
    const handoff = this.session.metadata?.pendingHandoff;
    if (!handoff) return false;
    if (this.desktopHandoffPhase === 'running') return !this.isDeliveryConsumed(handoff.resumeId);
    this.desktopHandoffPhase = 'running';
    this.messageQueue.setHandoffResumeId(handoff.resumeId);
    setImmediate(() => {
      void this.resumeDesktopHandoff().catch((error) => {
        this.desktopHandoffPhase = 'ready';
        this.logger.warn('Desktop context handoff failed:', error);
      });
    });
    return true;
  }

  private async resumeDesktopHandoff(): Promise<void> {
    const { id, metadata } = this.session;
    const handoff = metadata?.pendingHandoff;
    if (!handoff || this.isCleaningUp()) return;
    const boundary = await acquireContextClearBoundary(id);
    try {
      const messages = this.db.getSDKMessageRepo();
      const stored = messages.getDeliveryContent(id, handoff.resumeId);
      if (stored?.sendStatus !== 'consumed') {
        const brief = await this.db.gateway.call(desktopContextHandoffReads, 'readBrief', {
          sessionId: id,
          inputId: handoff.inputId,
        });
        if (brief) {
          if (this.session.sdkSessionId === handoff.sourceSdkId) await this.startFreshContext();
          const content = formatHandoff(brief.text, handoff.note);
          if (!stored) {
            const divider: SDKUserMessage & { desktopContextHandoff: true } = {
              type: 'user',
              uuid: handoff.resumeId as SDKUserMessage['uuid'],
              session_id: id,
              parent_tool_use_id: null,
              message: { role: 'user', content: [{ type: 'text', text: content }] },
              desktopContextHandoff: true,
            };
            await this.db.saveUserMessage(id, divider, 'enqueued', 'system');
          }
          if ((await this.lifecycleManager.ensureQueryStarted()) === 'blocked')
            throw new Error('Fresh context is waiting for query startup.');
          await this.messageQueue.enqueueWithId(handoff.resumeId, content, false, {
            prepend: true,
          });
        } else {
          await this.showNotice(
            'The dispatched brief could not be recovered. Continuing without a handoff.'
          );
        }
      }
      const settled = await this.db.gateway.call(desktopContextHandoffWrites, 'write', {
        sessionId: id,
        handoff,
        clear: true,
      });
      if (!settled) throw new Error('Could not complete the desktop handoff.');
      delete this.session.metadata.pendingHandoff;
      this.desktopHandoffPhase = undefined;
      this.messageQueue.setHandoffResumeId();
    } finally {
      boundary.release();
    }
    const status = this.stateManager.getState().status;
    if (status === 'interrupted' || this.session.sdkSessionId === handoff.sourceSdkId)
      await this.stateManager.setIdle();
    if (this.stateManager.isIdle()) await this.replayPendingMessagesForImmediateMode();
  }

  private async clearCodexContext(): Promise<void> {
    if (!this.oxap?.clear) await this.refuseContextClear();
    try {
      const reset = await this.resetQuery({ restartQuery: false });
      if (!reset.success) await this.lifecycleManager.stop({ catchQueryErrors: true });
      await this.retirePastSdkContext();
      await this.oxap!.clear!();
    } catch (error) {
      if (error instanceof OxapReopenRefusedError)
        throw new ClearConversationUnsupportedError(error.message);
      this.logger.warn('Failed to clear the Codex thread:', error);
      await this.refuseContextClear('Could not clear the Codex thread. No message was sent.');
    }
  }

  private async refuseContextClear(message?: string): Promise<never> {
    const error = new ClearConversationUnsupportedError(message);
    try {
      await this.showNotice(error.message);
    } catch (cause) {
      this.logger.warn('Failed to save the Codex context-clear refusal:', cause);
      this.internalEventBus.publishAsync('session.error', {
        sessionId: this.session.id,
        error: error.message,
        details: {
          category: ErrorCategory.SYSTEM,
          message: error.message,
          userMessage: error.message,
        },
      });
    }
    throw error;
  }

  private async retirePastSdkContext(): Promise<void> {
    const pastSdkSessionIds = this.nextPastSdkSessionIds();
    const lastSdkCost = this.session.metadata?.lastSdkCost || 0;
    if (lastSdkCost > 0 || pastSdkSessionIds) {
      const costBaseline = this.session.metadata?.costBaseline || 0;
      this.session.metadata = {
        ...this.session.metadata,
        costBaseline: lastSdkCost > 0 ? costBaseline + lastSdkCost : costBaseline,
        lastSdkCost: lastSdkCost > 0 ? 0 : this.session.metadata?.lastSdkCost,
        ...(pastSdkSessionIds ? { pastSdkSessionIds } : {}),
      };
      await this.db.updateSession(this.session.id, { metadata: this.session.metadata });
    }
  }

  private async runClearConversationFlow(): Promise<void> {
    await this.retirePastSdkContext();

    await this.lifecycleManager.ensureQueryStarted();
    this.messageHandler.suppressIdleForNextTurnEnd();
    const clearMessageId = generateUUID();
    const confirmedClear = this.messageHandler.armSuppressedResultWait(clearMessageId);
    let clearWaitOutcome: SuppressedResultOutcome | null = null;
    void confirmedClear.then((outcome) => {
      clearWaitOutcome = outcome;
    });
    try {
      await this.messageQueue.enqueueWithId(clearMessageId, '/clear', true);
    } catch (err) {
      this.messageHandler.clearIdleSuppression();
      if (clearWaitOutcome === 'cancelled') {
        throw new ClearConversationCancelledError();
      }
      if (err instanceof Error && err.name === 'MessageQueueTimeoutError') {
        this.logger.warn(
          `clearConversationContext: /clear delivery to the SDK timed out — resetting the ` +
            `query before rethrowing`
        );
        await this.resetQueryForcingTeardown();
      }
      throw err;
    }
    this.messageHandler.markClearMessageSent();
    this.messageHandler.startSuppressedResultTimer(this.clearConfirmTimeoutMs);
    const clearOutcome = await confirmedClear;
    if (clearOutcome === 'confirmed') {
      return;
    }
    this.messageHandler.clearIdleSuppression();
    if (clearOutcome === 'cancelled') {
      throw new ClearConversationCancelledError();
    }
    this.logger.warn(
      `clearConversationContext: /clear not confirmed within ${this.clearConfirmTimeoutMs / 1000}s ` +
        `— resetting the query and proceeding without confirmed clear`
    );
    await this.resetQueryForcingTeardown();
  }

  private async resetQueryForcingTeardown(): Promise<void> {
    const resetResult = await this.resetQuery();
    if (!resetResult.success) {
      this.logger.warn(
        `clearConversationContext: query reset failed (${resetResult.error ?? 'unknown error'}) ` +
          `— forcing query teardown before proceeding`
      );
      await this.lifecycleManager.stop({ catchQueryErrors: true }).catch((stopError) => {
        this.logger.warn('clearConversationContext: forced teardown failed:', stopError);
      });
    }
  }

  overrideClearConfirmTimeoutMsForTest(ms: number): void {
    this.clearConfirmTimeoutMs = ms;
  }

  private nextPastSdkSessionIds(): string[] | undefined {
    const current = this.session.sdkSessionId;
    if (!current) return undefined;
    const existing = this.session.metadata?.pastSdkSessionIds ?? [];
    if (existing[existing.length - 1] === current) return undefined;
    const PAST_SDK_SESSION_IDS_CAP = 50;
    const next = [...existing, current];
    return next.length > PAST_SDK_SESSION_IDS_CAP
      ? next.slice(next.length - PAST_SDK_SESSION_IDS_CAP)
      : next;
  }

  private async switchAndRetryForFallback(
    lastUserMessage: { uuid: string; content: string | MessageContent[] } | null,
    entry: FallbackModelEntry,
    episodeGeneration: number,
    queryGeneration?: number
  ): Promise<boolean> {
    if (!lastUserMessage) {
      this.logger.warn('Fallback switch skipped: no last user message available.');
      await this.stateManager.setIdle();
      return false;
    }
    const querySuperseded = (): boolean =>
      queryGeneration !== undefined && this.getQueryGeneration() !== queryGeneration;
    try {
      await this.lifecycleManager.stop();

      if (this.rateLimitWatchdog.isSuperseded(episodeGeneration) || querySuperseded()) {
        this.logger.info('Fallback switch aborted after teardown (episode superseded).');
        return false;
      }

      if (!this.session.config.provider) {
        this.session.config.provider = 'anthropic';
        await this.db.updateSession(this.session.id, {
          config: { model: this.session.config.model, provider: 'anthropic' } as SessionConfig,
        });
      }

      const result = await this.modelSwitchHandler.switchModel(
        entry.model,
        entry.provider,
        false,
        undefined,
        true
      );
      if (this.rateLimitWatchdog.isSuperseded(episodeGeneration) || querySuperseded()) {
        this.logger.info('Fallback switch aborted after model switch (episode superseded).');
        return false;
      }
      if (!result.success) {
        this.logger.warn(
          `Fallback switch to ${entry.provider}/${entry.model} failed: ${result.error}. ` +
            `Will try the next chain entry.`
        );
        return false;
      }

      if (entry.thinkingLevel !== undefined)
        await this.sessionConfigHandler.updateConfig({ thinkingLevel: entry.thinkingLevel });

      return await this.executeRateLimitAutoRetry(
        lastUserMessage,
        episodeGeneration,
        queryGeneration
      );
    } catch (err) {
      this.logger.error('Fallback switch-and-retry failed:', err);
      await this.stateManager.setIdle();
      return false;
    }
  }

  private async resolveModelIdOrDefault(provider: string, model: string): Promise<string> {
    try {
      return await resolveModelAlias(model, 'global', provider);
    } catch {
      return model;
    }
  }

  private async executeRateLimitAutoRetry(
    lastUserMessage: { uuid: string; content: string | MessageContent[] } | null,
    episodeGeneration?: number,
    queryGeneration?: number
  ): Promise<boolean> {
    if (!lastUserMessage) {
      this.logger.warn('Rate limit auto-retry skipped: no last user message available.');
      await this.stateManager.setIdle();
      return false;
    }

    this.logger.info(
      `Rate limit auto-retry: re-enqueueing user message ${lastUserMessage.uuid} ` +
        `and restarting query.`
    );

    try {
      await this.stateManager.setIdle({ suppressDeliveryWaiters: true });

      if (
        episodeGeneration !== undefined &&
        this.rateLimitWatchdog.isSuperseded(episodeGeneration)
      ) {
        this.logger.info('Rate limit auto-retry aborted before re-enqueue (episode superseded).');
        this.stateManager.releaseIdleWaiters(episodeGeneration);
        return false;
      }
      if (queryGeneration !== undefined && this.getQueryGeneration() !== queryGeneration) {
        this.logger.info(
          'Rate limit auto-retry aborted before re-enqueue (the originating query was superseded).'
        );
        return false;
      }

      if (this.queryRunner instanceof QueryRunner)
        this.queryRunner.retryPromptIdentity.retry(lastUserMessage.uuid);
      const retryOutcome = await this.startQueryAndEnqueue(
        lastUserMessage.uuid,
        lastUserMessage.content,
        episodeGeneration,
        { prepend: true, queryGeneration }
      );
      if (retryOutcome === 'aborted') {
        this.logger.info(
          'Rate limit auto-retry aborted during re-enqueue (the originating query was superseded).'
        );
        return false;
      }
      return true;
    } catch (error) {
      this.logger.error('Rate limit auto-retry failed:', error);
      if (queryGeneration === undefined || this.getQueryGeneration() === queryGeneration) {
        await this.stateManager.setIdle({ suppressDeliveryWaiters: true });
      }
      return false;
    }
  }

  async cancelRateLimitRetry(): Promise<void> {
    this.networkPause.stop();
    this.stopLoginHold();
    const owner = this.stateManager.getCurrentIdleOwner();
    await runRateLimitManualCancel({
      db: this.db,
      sessionId: this.session.id,
      getLiveEpisodeMessageUuid: () => this.rateLimitWatchdog.getState().lastUserMessage?.uuid,
      getPersistedArmMessageUuid: () =>
        this.rateLimitWatchdog.getPersistedEpisodeMessageUuid?.() ?? undefined,
      cancelWatchdog: () => this.rateLimitWatchdog.cancel(false),
      isInMemoryCooldown: () =>
        this.rateLimitWatchdog.isRecoveryPending() ||
        this.stateManager.getState().status === 'rate_limit_cooldown',
      clearCooldown: () =>
        this.stateManager.getState().status === 'waiting_for_input'
          ? undefined
          : this.stateManager.setIdle({ owner }),
      publishStatusesFailed: async (messageIds) => {
        await this.internalEventBus
          .publish('messages.statusChanged', {
            sessionId: this.session.id,
            messageIds,
            status: 'failed',
          })
          .catch(() => {});
      },
      onPersistedCooldownReadError: () => {
        this.logger.warn('Failed to inspect the persisted rate-limit cooldown on cancel.');
      },
      onDeliveryCancelError: (error) => {
        this.logger.warn('Failed to cancel the parked delivery for the retry episode:', error);
      },
    });
  }

  async retryNowAfterRateLimit(): Promise<boolean> {
    if (await this.networkPause.resumeNow()) return true;
    const persistedEpisodeMessageUuid = this.rateLimitWatchdog.getPersistedEpisodeMessageUuid();
    if (this.rateLimitWatchdog.isPersistedCooldownArmed()) {
      this.rateLimitWatchdog.resumePersistedCooldown();
      return await runRateLimitManualRetry({
        db: this.db,
        sessionId: this.session.id,
        episodeMessageUuid: persistedEpisodeMessageUuid ?? undefined,
        clearCooldown: () => this.stateManager.setIdle(),
      });
    }
    const fired = this.rateLimitWatchdog.retryNow();
    if (!fired) {
      this.logger.warn('retryNowAfterRateLimit: no cooldown retry is pending.');
    }
    return fired;
  }

  isRateLimitBannerCancelled(): boolean {
    return this.rateLimitWatchdog.isRateLimitBannerCancelled();
  }

  getRateLimitWatchdogState() {
    return this.rateLimitWatchdog.getState();
  }

  forgetModelLimits(): Promise<void> {
    return this.rateLimitWatchdog.forgetModelLimits();
  }

  async handleQuestionResponse(
    toolUseId: string,
    responses: QuestionDraftResponse[]
  ): Promise<void> {
    await this.askUserQuestionHandler.handleQuestionResponse(toolUseId, responses);
  }

  async updateQuestionDraft(draftResponses: QuestionDraftResponse[]): Promise<void> {
    await this.askUserQuestionHandler.updateQuestionDraft(draftResponses);
  }

  async handleQuestionCancel(toolUseId: string): Promise<void> {
    await this.askUserQuestionHandler.handleQuestionCancel(toolUseId);
  }

  async markPendingQuestionOrphaned(
    telemetryReason: 'agent_session_terminated' | 'rehydrate_failed' = 'agent_session_terminated'
  ): Promise<boolean> {
    return this.askUserQuestionHandler.markQuestionOrphaned(telemetryReason);
  }

  async handleModelSwitch(
    newModel: string,
    newProvider: string,
    nonInterrupting = false,
    commit?: RuntimeSettingsCommit,
    thinkingLevel?: Thinking
  ): Promise<ModelSwitchResult> {
    const args: [boolean?, RuntimeSettingsCommit?, boolean?, Thinking?] =
      thinkingLevel !== undefined
        ? [false, undefined, false, thinkingLevel]
        : commit
          ? [nonInterrupting, commit]
          : nonInterrupting
            ? [true]
            : [];
    const switchModel = () => this.modelSwitchHandler.switchModel(newModel, newProvider, ...args);
    const effort = commit?.thinkingLevel ?? thinkingLevel;
    const result =
      effort === undefined
        ? await switchModel()
        : await this.commitThinkingLevel(effort, switchModel, newModel);
    if (result.success) {
      if (thinkingLevel !== undefined) await this.applyThinkingLevel();
      await this.rateLimitWatchdog.forgetModelLimits();
    }
    return result;
  }

  private providerNoticeShown: string | null = null;
  private modelSwitchBusy = false;
  private modelSwitchChain: Promise<unknown> = Promise.resolve();

  private queueModelSwitch<T>(run: () => Promise<T>): Promise<T> {
    const next = this.modelSwitchChain.then(async () => {
      this.modelSwitchBusy = true;
      try {
        return await run();
      } finally {
        this.modelSwitchBusy = false;
      }
    });
    this.modelSwitchChain = next.catch(() => undefined);
    return next;
  }

  requestModelSwitch(
    model: string,
    provider: string,
    stillWanted?: () => boolean,
    thinkingLevel?: Thinking
  ): Promise<{ success: boolean; model: string; error?: string; pending?: PendingModelSwitch }> {
    return this.queueModelSwitch(async () =>
      stillWanted && !stillWanted()
        ? { success: false, model: this.session.config.model, error: 'The switch was superseded' }
        : this.runModelSwitchRequest(model, provider, thinkingLevel)
    );
  }

  private async runModelSwitchRequest(
    model: string,
    provider: string,
    thinkingLevel?: Thinking
  ): Promise<{ success: boolean; model: string; error?: string; pending?: PendingModelSwitch }> {
    const invalid = await this.modelSwitchHandler.invalidModel(model, provider, thinkingLevel);
    if (invalid) {
      await this.applyPendingModelSwitch();
      return { success: false, model: this.session.config.model, error: invalid };
    }
    const live = await this.modelSwitchHandler.canSwitchLive(model, provider);
    if (modelSwitchTiming(this.stateManager.getState().status, live) === 'now') {
      await this.setPendingModelSwitch(undefined);
      return this.handleModelSwitch(model, provider, false, undefined, thinkingLevel);
    }
    const pending: PendingModelSwitch = { model, provider, requestedAt: Date.now() };
    if (thinkingLevel !== undefined) pending.thinkingLevel = storedThinking(thinkingLevel);
    await this.setPendingModelSwitch(pending);
    const applied =
      modelSwitchTiming(this.stateManager.getState().status) === 'now' &&
      (await this.applyPendingModelSwitch());
    if (this.session.metadata?.pendingModelSwitch) return { success: true, model, pending };
    return applied
      ? { success: true, model }
      : { success: false, model: this.session.config.model, error: 'The model switch failed' };
  }

  cancelPendingModelSwitch(): Promise<{ cancelled: boolean }> {
    return this.queueModelSwitch(async () => {
      const cancelled = !!this.session.metadata?.pendingModelSwitch;
      await this.setPendingModelSwitch(undefined);
      return { cancelled };
    });
  }

  private async applyPendingModelSwitch(): Promise<boolean> {
    const pending = this.session.metadata?.pendingModelSwitch;
    if (!pending || modelSwitchTiming(this.stateManager.getState().status) !== 'now') return false;
    await this.setPendingModelSwitch(undefined);
    const { model, provider, thinkingLevel } = pending;
    const result = await this.handleModelSwitch(model, provider, false, undefined, thinkingLevel);
    if (!result.success && !result.reported) {
      const message = `The switch to ${pending.model} requested during the last turn failed: ${result.error ?? 'unknown error'}`;
      this.logger.warn(message);
      await this.errorManager
        .handleError(
          this.session.id,
          new Error(message),
          ErrorCategory.MODEL,
          message,
          this.stateManager.getState(),
          { requestedModel: pending.model, currentModel: this.session.config.model }
        )
        .catch(() => undefined);
    }
    return result.success;
  }

  private async setPendingModelSwitch(pending: PendingModelSwitch | undefined): Promise<void> {
    if (!pending && !this.session.metadata?.pendingModelSwitch) return;
    this.session.metadata = {
      ...this.session.metadata,
      pendingModelSwitch: pending ?? null,
    } as SessionMetadata;
    await this.db.updateSession(this.session.id, { metadata: this.session.metadata });
    await this.internalEventBus.publish('session.updated', {
      sessionId: this.session.id,
      source: 'model-switch-pending',
      session: { metadata: this.session.metadata },
    });
  }

  getCurrentModel(): CurrentModelInfo {
    return this.modelSwitchHandler.getCurrentModel();
  }

  async setMaxThinkingTokens(tokens: number | null): Promise<{ success: boolean; error?: string }> {
    return this.sdkRuntimeConfig.setMaxThinkingTokens(tokens);
  }

  commitThinkingLevel<T extends { success: boolean }>(
    level: Thinking,
    persist: () => Promise<T>,
    model = this.session.config.model
  ): Promise<T> {
    const reasoning =
      this.session.config.harness === 'oxap-codex' && savedOxapCodexReasoning(model, level);
    return reasoning && this.oxap?.commitThinking
      ? this.oxap.commitThinking(reasoning, persist)
      : persist();
  }

  async applyThinkingLevel(): Promise<void> {
    if (isOxapHarness(this.session.config.harness)) return;
    const level = this.optionsBuilder.getEffectiveThinkingLevel();
    getProviderRegistry()
      .get(this.session.config.provider ?? '')
      ?.setSessionThinkingConfig?.(this.session.id, level);
    const update = liveThinkingUpdate(this.optionsBuilder.resolveThinkingOptions(), level);
    setKeyBridgeThinkingOff(this.session.id, update.disableThinking === true);
    await this.sdkRuntimeConfig.applyThinking(update);
  }

  async setPermissionMode(mode: string): Promise<{ success: boolean; error?: string }> {
    return this.sdkRuntimeConfig.setPermissionMode(mode);
  }

  async getToolInventory(): Promise<SessionToolInventory> {
    return this.queryRunner.getToolInventory();
  }

  async applyToolChoice(key: SessionToolChoiceKey): Promise<SessionToolApplication> {
    if (key.startsWith('skill:') && this.isQueryActiveOrStarting())
      return { application: 'restart_required', reason: 'instructions_reload_unavailable' };
    return this.queryRunner.applyToolChoice();
  }

  async refreshToolsContextUsage(): Promise<void> {
    await this.sdkRuntimeConfig.refreshContextUsage();
  }

  async updateConfig(configUpdates: Partial<Session['config']>): Promise<void> {
    await this.sessionConfigHandler.updateConfig(configUpdates);
  }

  replaceAllRuntimeMcpServers(mcpServers: Record<string, McpServerConfig>): void {
    this.session.config = {
      ...this.session.config,
      mcpServers,
    };
    this.emitMcpAttachLog('replace', Object.keys(mcpServers));
    this.syncRuntimeMcpServersToActiveQuery('replace', Object.keys(mcpServers));
  }

  setRuntimeMcpServers(mcpServers: Record<string, McpServerConfig>): void {
    this.replaceAllRuntimeMcpServers(mcpServers);
  }

  mergeRuntimeMcpServers(additional: Record<string, McpServerConfig>): void {
    const existing = this.session.config?.mcpServers ?? {};
    this.session.config = {
      ...this.session.config,
      mcpServers: {
        ...existing,
        ...additional,
      },
    };
    this.emitMcpAttachLog('merge', Object.keys(additional));
    this.syncRuntimeMcpServersToActiveQuery('merge', Object.keys(additional));
  }

  detachRuntimeMcpServer(name: string): void {
    const existing = this.session.config?.mcpServers;
    if (!existing || !(name in existing)) return;
    const updated = { ...existing };
    delete updated[name];
    this.session.config = {
      ...this.session.config,
      mcpServers: updated,
    };
    this.emitMcpAttachLog('detach', [name]);
    this.syncRuntimeMcpServersToActiveQuery('detach', [name]);
  }

  get mcpOAuthProxy() {
    return this.runtimeOptions.mcpOAuthProxy;
  }

  private mcpReconcileRequested = 0;
  private mcpReconcileApplied = 0;

  reconcileEffectiveMcpServers(): void {
    this.syncRuntimeMcpServersToActiveQuery('reconcile', []);
  }

  private syncRuntimeMcpServersToActiveQuery(
    action: 'merge' | 'detach' | 'replace' | 'reconcile',
    servers: string[]
  ): void {
    const queryObject = this.queryObject;
    if (!queryObject) return;

    const setMcpServers = queryObject.setMcpServers?.bind(queryObject);
    if (!setMcpServers) return;

    const requested = ++this.mcpReconcileRequested;
    void this.optionsBuilder
      .getEffectiveMcpServers()
      .then(async (effective) => {
        if (queryObject !== this.queryObject || requested < this.mcpReconcileApplied) return;
        this.mcpReconcileApplied = requested;
        const effectiveMcpServers = effective ?? {};
        const result = await setMcpServers(effectiveMcpServers);
        if (queryObject !== this.queryObject) return;
        this.logger.info(
          `mcp.attach.live ${JSON.stringify({
            event: 'mcp.attach.live',
            sessionId: this.session.id,
            action,
            servers: [...servers].sort(),
            effectiveServers: Object.keys(effectiveMcpServers).sort(),
            added: result.added,
            removed: result.removed,
            errors: result.errors,
          })}`
        );
        this.recordMcpAttachOutcomes(result);
        if (action === 'reconcile')
          this.messageHub.event(
            'session.toolInventory.changed',
            { sessionId: this.session.id },
            { channel: `session:${this.session.id}` }
          );
      })
      .catch((error) => {
        this.logger.warn(
          `mcp.attach.live failed for session ${this.session.id} after ${action} [${servers
            .slice()
            .sort()
            .join(', ')}]: ${error instanceof Error ? error.message : String(error)}`
        );
      });
  }

  private recordMcpAttachOutcomes(result: McpSetServersResult): void {
    const errors = result.errors ?? {};
    const outcomes = new Map<string, string | null>();
    for (const name of result.added ?? []) outcomes.set(name, errors[name] ?? null);
    for (const [name, message] of Object.entries(errors)) outcomes.set(name, message);
    if (outcomes.size === 0) return;

    try {
      const repo = this.db.appMcpServers;
      repo.recordAttachOutcomes(
        [...outcomes].map(([name, error]) => ({
          name: repo.getByName(name) ? name : reservedMcpRenameSource(name),
          error,
        }))
      );
    } catch (error) {
      this.logger.warn(
        `mcp.attach.live status not recorded for session ${this.session.id}: ` +
          `${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private emitMcpAttachLog(action: 'merge' | 'detach' | 'replace', servers: string[]): void {
    const ctx = this.session.context ?? {};
    const sessionId = this.session.id;
    const isSubSession = sessionId.includes(':task:') && sessionId.includes(':exec:');
    const taskId =
      ctx.taskId ?? (isSubSession ? sessionId.split(':task:')[1]?.split(':')[0] : undefined);
    const payload = {
      event: 'mcp.attach',
      sessionId,
      action,
      servers: [...servers].sort(),
      ...(ctx.spaceId ? { spaceId: ctx.spaceId } : {}),
      ...(taskId ? { taskId } : {}),
    };
    this.logger.info(`mcp.attach ${JSON.stringify(payload)}`);
  }

  setRuntimeSystemPrompt(systemPrompt: SystemPromptConfig): void {
    this.session.config = {
      ...this.session.config,
      systemPrompt,
    };
  }

  applyCommittedInputDraft(text: string | null): void {
    this.sessionConfigHandler.applyCommittedInputDraft(text);
  }

  updateMetadata(updates: Partial<Session>): Promise<void> {
    return this.sessionConfigHandler.updateMetadata(updates);
  }

  getProcessingState(): AgentProcessingState {
    return this.stateManager.getState();
  }

  getContextInfo(): ContextInfo | null {
    return this.contextTracker.getContextInfo();
  }

  getSdkCapabilities(): ReadonlySet<string> {
    return this.messageHandler.getSdkCapabilities();
  }

  isQueryActiveOrStarting(): boolean {
    return Boolean(this.queryObject || this.queryPromise || this.messageQueue.isRunning());
  }

  getFirstMessageReceived(): boolean {
    return this.firstMessageReceived;
  }

  getSessionData(): Session {
    return this.session;
  }

  getSDKMessages(
    limit?: number,
    before?: number,
    since?: number,
    beforeRowid?: number,
    sinceRowid?: number
  ): {
    messages: Array<
      ChatMessage & { timestamp: number; origin?: MessageOrigin; sendStatus?: string }
    >;
    hasMore: boolean;
  } {
    return this.db.getSDKMessages(this.session.id, limit, before, since, beforeRowid, sinceRowid);
  }

  getBackgroundTaskMessages(): Array<ChatMessage & { timestamp: number }> {
    return this.db.getBackgroundTaskMessages(this.session.id);
  }

  getSDKMessageCount(): number {
    return this.db.getSDKMessageCount(this.session.id);
  }

  getSDKSessionId(): string | null {
    if (!this.queryObject || !('sessionId' in this.queryObject)) return null;
    return this.queryObject.sessionId as string;
  }

  async getSlashCommands(): Promise<string[]> {
    return this.slashCommandManager.getSlashCommands();
  }

  async handleQueryTrigger(options?: {
    deliverIndividually?: boolean;
    excludeMessageUuid?: string;
    skipContextReset?: boolean;
    skipResetCoordination?: boolean;
    pendingTaskInput?: boolean;
  }): Promise<{ success: boolean; messageCount: number; error?: string }> {
    return this.queryModeHandler.handleQueryTrigger(options);
  }

  async restartQuery(): Promise<{ blocked: boolean }> {
    return await this.lifecycleManager.restartQuery();
  }

  async restart(options?: {
    beforeStart?: () => void | Promise<void>;
    skipTranscriptGuard?: boolean;
  }): Promise<{ blocked: boolean }> {
    this.rateLimitWatchdog.cancel();
    this.networkPause.stop();
    this.stopLoginHold();
    return await this.lifecycleManager.restart(options);
  }

  async validateSdkTranscript(): Promise<SDKTranscriptCheck> {
    return await this.lifecycleManager.validateSdkTranscript();
  }

  getRewindPoints(): RewindPoint[] {
    return this.rewindHandler.getRewindPoints();
  }

  previewRewind(checkpointId: string): Promise<RewindPreview> {
    return this.rewindHandler.previewRewind(checkpointId);
  }

  executeRewind(checkpointId: string, mode: RewindMode): Promise<RewindResult> {
    return this.rewindHandler.executeRewind(checkpointId, mode);
  }

  executeSelectiveRewind(messageIds: string[], mode?: RewindMode): Promise<SelectiveRewindResult> {
    return this.rewindHandler.executeSelectiveRewind(messageIds, mode);
  }

  setPendingResumeSessionAt(messageUuid: string): void {
    this.pendingResumeSessionAt = messageUuid;
  }

  peekPendingResumeSessionAt(): string | undefined {
    return this.pendingResumeSessionAt;
  }

  clearPendingResumeSessionAt(): void {
    this.pendingResumeSessionAt = undefined;
  }

  consumePendingResumeSessionAt(): string | undefined {
    const value = this.pendingResumeSessionAt;
    this.pendingResumeSessionAt = undefined;
    return value;
  }

  async reevaluateContextBudgetAfterModelSwitch(opts?: {
    queueClearEpochAtStart?: number;
    userInterruptEpochAtStart?: number;
  }): Promise<void> {
    this.messageQueue.holdInternalCompactionDelivery();
    const queueClearEpochAtStart =
      opts?.queueClearEpochAtStart ?? this.messageQueue.getClearEpoch();
    const userInterruptEpochAtStart =
      opts?.userInterruptEpochAtStart ?? this.messageQueue.getUserInterruptEpoch();
    const decision = this.contextBudgetReevaluationQueue.then(async () => {
      const trackerInfo = this.contextTracker.getContextInfo();
      if (!trackerInfo || trackerInfo.totalUsed <= 0) return null;
      const run = runContextBudgetReevaluation({
        session: this.session,
        trackerInfo,
        getDesktopContextBudget: () => this.desktopContextBudget,
        resolveModelInfo: () =>
          this.resolveSessionModelInfoWithRetry(queueClearEpochAtStart, userInterruptEpochAtStart),
        limitRecoveryPending: this.isLimitRecoveryPending(),
        contextTracker: this.contextTracker,
        messageQueue: this.messageQueue,
        stateManager: this.stateManager,
        logger: this.logger,
        queueClearEpochAtStart,
        userInterruptEpochAtStart,
      });
      this.messageQueue.setDeliveryGate(
        boundedDeliveryGate(
          run.then(() => undefined).catch(() => {}),
          Date.now() + 5000
        )
      );
      return run;
    });
    this.contextBudgetReevaluationQueue = decision.then(
      () => undefined,
      () => undefined
    );
    const reevaluation = decision
      .then(() => undefined)
      .catch((error) => {
        this.logger.warn('post-switch context budget evaluation failed:', error);
      })
      .finally(() => {
        this.messageQueue.releaseInternalCompactionDelivery();
      });
    this.messageQueue.setDeliveryGate(boundedDeliveryGate(reevaluation, Date.now() + 5000));
    await reevaluation;
  }

  private async resolveSessionModelInfoWithRetry(
    originQueueClearEpoch: number,
    originUserInterruptEpoch: number
  ): Promise<ModelInfo | null> {
    const deadlineAt = Date.now() + 4_000;
    const attemptPromise = (async (): Promise<ModelInfo | null> => {
      for (;;) {
        const modelInfo = await this.resolveSessionCatalogModelInfo();
        if (modelInfo) return modelInfo;
        if (Date.now() >= deadlineAt) return null;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 250);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
        });
      }
    })();
    const bounded = await Promise.race([
      attemptPromise,
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 4_000);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      }),
    ]);
    if (bounded === null) {
      void attemptPromise
        .then((lateModelInfo) => {
          if (lateModelInfo) {
            void this.reevaluateContextBudgetAfterModelSwitch({
              queueClearEpochAtStart: originQueueClearEpoch,
              userInterruptEpochAtStart: originUserInterruptEpoch,
            });
          }
        })
        .catch(() => {});
    }
    return bounded;
  }

  private async resolveSessionCatalogModelInfo(): Promise<ModelInfo | null> {
    const session = neoCompactionView(this.db, this.session);
    const { cacheKey, modelInfo: cached } = await resolveSessionContextModelInfo(session);
    if (cacheKey !== 'global') return cached;
    if (cached) return cached;
    await initializeModels().catch(() => {});
    return getSessionContextModelInfo(session);
  }

  incrementQueryGeneration(): number {
    const next = ++this._queryGeneration;
    this.stateManager.noteQueryOwnerGeneration(next);
    this.taskNotificationRequeryAwaitingSdkIdle = false;
    this.taskNotificationRequeryBusyInterruptGeneration = null;
    return next;
  }

  getQueryGeneration(): number {
    return this._queryGeneration;
  }

  isCleaningUp(): boolean {
    return this._isCleaningUp;
  }

  async onSDKMessage(
    message: import('@hyperneo/shared/sdk').SDKMessage,
    _queuedMessages?: Array<import('@hyperneo/shared/sdk').SDKMessage>,
    runnerGeneration?: number
  ): Promise<void> {
    const queryGeneration = runnerGeneration ?? this.getQueryGeneration();
    if (
      queryGeneration === this.getQueryGeneration() &&
      isSDKSessionStateChangedMessage(message) &&
      message.state !== 'idle'
    ) {
      this.taskNotificationRequeryAwaitingSdkIdle = true;
    }
    const observingResult = message.type === 'result';
    if (observingResult) {
      this.taskNotificationRequeryObservingResultDepth += 1;
    }
    try {
      try {
        await this.messageHandler.handleMessage(message, queryGeneration);
      } catch (error) {
        if (this.getQueryGeneration() === queryGeneration) {
          this.observeTaskNotificationResult(message);
        }
        throw error;
      }
      if (this.getQueryGeneration() !== queryGeneration) return;
      this.observeTaskNotificationResult(message);
    } finally {
      if (observingResult) {
        this.taskNotificationRequeryObservingResultDepth -= 1;
        if (this.taskNotificationRequeryObservingResultDepth === 0) {
          this.flushPendingTaskNotificationRequery();
        }
      }
    }
  }

  private observeTaskNotificationResult(message: import('@hyperneo/shared/sdk').SDKMessage): void {
    if (isSDKSessionStateChangedMessage(message)) {
      if (message.state === 'idle') {
        this.taskNotificationRequeryAwaitingSdkIdle = false;
        this.taskNotificationRequeryBusyInterruptGeneration = null;
        this.flushPendingTaskNotificationRequery();
      } else {
        this.taskNotificationRequeryAwaitingSdkIdle = true;
      }
      return;
    }
    if (message.type !== 'result') return;
    const parentToolUseId = (
      message as import('@hyperneo/shared/sdk').SDKMessage & {
        parent_tool_use_id?: string | null;
      }
    ).parent_tool_use_id;
    if (parentToolUseId !== null && parentToolUseId !== undefined) return;
    this.taskNotificationRequeryContinueMessageId = null;
    const { decision } = this.advanceTaskNotificationRequery({ kind: 'result', message });
    if (decision.action === 'reset') {
      this.resetTaskNotificationRequery();
      return;
    }
    if (decision.action === 'hold') {
      if (!this.taskNotificationRequeryExhausted && this.hasQueuedFollowUpDelivery()) {
        this.taskNotificationRequeryEpisodeToken += 1;
        this.clearTaskNotificationRequeryTimer();
        this.taskNotificationRequeryPending = true;
        this.taskNotificationRequeryPendingDelayMs = taskNotificationRequeryDelayMs(
          this.taskNotificationRequeryEpisode?.attempts ?? 0
        );
        this.attachTaskNotificationRequerySettlementWatcher();
      }
      return;
    }
    if (decision.action === 'escalate') {
      this.clearTaskNotificationRequeryTimer();
      this.taskNotificationRequeryPending = false;
      this.taskNotificationRequeryExhausted = true;
      void this.escalateTaskNotificationRequeryExhaustion();
      return;
    }
    if (decision.action !== 'requery') return;
    if (
      this.taskNotificationRequerySuppressedGeneration === this.getQueryGeneration() ||
      this.taskNotificationRequeryBusyInterruptGeneration === this.getQueryGeneration()
    ) {
      return;
    }
    this.taskNotificationRequeryEpisodeToken += 1;
    this.taskNotificationRequeryInterruptionGeneration = this.getQueryGeneration();
    if (
      !this.taskNotificationRequeryAwaitingSdkIdle &&
      this.stateManager.getState().status === 'idle'
    ) {
      this.scheduleTaskNotificationRequery(decision.delayMs);
    } else {
      this.clearTaskNotificationRequeryTimer();
      this.taskNotificationRequeryPending = true;
      this.taskNotificationRequeryPendingDelayMs = decision.delayMs;
      this.attachTaskNotificationRequerySettlementWatcher();
    }
  }

  private hasQueuedFollowUpDelivery(): boolean {
    if (this.messageQueue.size() > 0) return true;
    const status = this.stateManager.getState().status;
    if (status === 'queued' || status === 'waiting_for_input' || status === 'interrupted') {
      return true;
    }
    const jobQueue = this.db.getJobQueueRepo?.();
    const activeUuids = jobQueue?.activeDeliveryMessageUuids(this.session.id);
    if (!activeUuids || activeUuids.size === 0) return false;
    for (const uuid of activeUuids) {
      const consumed = this.db.getMessageByStatusAndUuid?.(this.session.id, 'consumed', uuid);
      if (!consumed) return true;
    }
    return false;
  }

  private scheduleTaskNotificationRequery(delayMs: number): void {
    this.clearTaskNotificationRequeryTimer();
    const timer = setTimeout(() => {
      this.taskNotificationRequeryTimer = null;
      void this.runTaskNotificationRequeryContinue();
    }, delayMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.taskNotificationRequeryTimer = timer;
    this.attachTaskNotificationRequerySettlementWatcher();
  }

  private attachTaskNotificationRequerySettlementWatcher(): void {
    const episodeToken = this.taskNotificationRequeryEpisodeToken;
    const owningQuery = this.queryPromise;
    if (!owningQuery) return;
    const onSettled = () => this.releaseTaskNotificationRequeryProtocolOnSettlement(episodeToken);
    void owningQuery.then(onSettled, onSettled);
  }

  private releaseTaskNotificationRequeryProtocolOnSettlement(episodeToken: number): void {
    if (
      this._isCleaningUp ||
      episodeToken !== this.taskNotificationRequeryEpisodeToken ||
      (!this.taskNotificationRequeryAwaitingSdkIdle && !this.taskNotificationRequeryPending)
    ) {
      return;
    }
    this.taskNotificationRequeryAwaitingSdkIdle = false;
    this.taskNotificationRequeryBusyInterruptGeneration = null;
    this.flushPendingTaskNotificationRequery();
  }

  private clearTaskNotificationRequeryTimer(): void {
    if (!this.taskNotificationRequeryTimer) return;
    clearTimeout(this.taskNotificationRequeryTimer);
    this.taskNotificationRequeryTimer = null;
  }

  private persistTaskNotificationRequeryEpisode(
    episode: TaskNotificationRequeryEpisode
  ): Promise<void> {
    this.taskNotificationRequeryEpisode = episode;
    this.taskNotificationRequeryExhausted = !episode.closed && episode.escalation !== 'none';
    this.session.metadata.taskNotificationRequeryEpisode = episode;
    const write = this.taskNotificationRequeryEpisodeWrites.then(() =>
      this.db
        .updateSession(this.session.id, {
          metadata: { taskNotificationRequeryEpisode: episode } as Session['metadata'],
        })
        .then(() => undefined)
    );
    this.taskNotificationRequeryEpisodeWrites = write.catch((error) => {
      this.logger.warn(
        `task-notification requery: failed to persist episode for session ${this.session.id}: ` +
          `${error instanceof Error ? error.message : String(error)}`
      );
    });
    return this.taskNotificationRequeryEpisodeWrites;
  }

  private advanceTaskNotificationRequery(signal: TaskNotificationRequerySignal): {
    episode: TaskNotificationRequeryEpisode | null;
    decision: TaskNotificationRequeryDecision;
  } {
    const prior = this.taskNotificationRequeryEpisode;
    const advanced = advanceTaskNotificationRequeryEpisode(prior, signal, {
      followUpQueued: signal.kind === 'result' ? this.hasQueuedFollowUpDelivery() : false,
    });
    if (advanced.episode !== null && advanced.episode !== prior) {
      void this.persistTaskNotificationRequeryEpisode(advanced.episode);
    }
    return advanced;
  }

  private closeTaskNotificationRequeryEpisode(): void {
    const prior = this.taskNotificationRequeryEpisode;
    if (!prior || prior.closed) return;
    this.resetTaskNotificationRequery();
    void this.persistTaskNotificationRequeryEpisode({ ...prior, closed: true });
  }

  resetTaskNotificationRequery(): void {
    this.clearTaskNotificationRequeryTimer();
    const continueMessageId = this.taskNotificationRequeryContinueMessageId;
    if (continueMessageId) {
      this.messageQueue.remove(continueMessageId);
    }
    this.taskNotificationRequeryPending = false;
    this.taskNotificationRequeryPendingDelayMs = null;
    this.taskNotificationRequeryInterruptionGeneration = null;
    this.taskNotificationRequeryContinueMessageId = null;
    this.taskNotificationRequeryEpisodeToken += 1;
  }

  private flushPendingTaskNotificationRequery(): void {
    if (this.taskNotificationRequeryObservingResultDepth > 0) return;
    if (!this.taskNotificationRequeryPending) return;
    this.taskNotificationRequeryPending = false;
    const delayMs = this.taskNotificationRequeryPendingDelayMs ?? 0;
    this.taskNotificationRequeryPendingDelayMs = null;
    if (
      this.taskNotificationRequeryInterruptionGeneration !== null &&
      this.taskNotificationRequeryInterruptionGeneration !== this.getQueryGeneration()
    ) {
      this.logger.warn(
        `task-notification requery: query replaced while a continuation was pending for session ` +
          `${this.session.id}; dropping the stale episode`
      );
      this.resetTaskNotificationRequery();
      return;
    }
    if (
      this._isCleaningUp ||
      this.stateManager.getState().status === 'rate_limit_cooldown' ||
      this.taskNotificationRequeryAwaitingSdkIdle
    ) {
      this.taskNotificationRequeryPending = true;
      this.taskNotificationRequeryPendingDelayMs = delayMs;
      return;
    }
    if (this.isLimitRecoveryPending()) {
      this.taskNotificationRequeryPending = true;
      this.taskNotificationRequeryPendingDelayMs = delayMs;
      this.scheduleTaskNotificationRequery(1000);
      return;
    }
    if (this.stateManager.getState().status !== 'idle') {
      this.taskNotificationRequeryPending = true;
      this.taskNotificationRequeryPendingDelayMs = delayMs;
      return;
    }
    this.scheduleTaskNotificationRequery(delayMs);
  }

  private async runTaskNotificationRequeryContinue(): Promise<void> {
    if (this._isCleaningUp) return;
    if (this.db.getSession(this.session.id)?.status === 'archived') return;
    const episodeToken = this.taskNotificationRequeryEpisodeToken;
    if (
      this.taskNotificationRequeryInterruptionGeneration !== null &&
      this.taskNotificationRequeryInterruptionGeneration !== this.getQueryGeneration()
    ) {
      this.logger.warn(
        `task-notification requery: query replaced since the hollow result ` +
          `(generation ${this.taskNotificationRequeryInterruptionGeneration} -> ` +
          `${this.getQueryGeneration()}); standing down for session ${this.session.id}`
      );
      this.resetTaskNotificationRequery();
      return;
    }
    if (
      this.taskNotificationRequerySuppressedGeneration === this.getQueryGeneration() ||
      this.taskNotificationRequeryBusyInterruptGeneration === this.getQueryGeneration()
    ) {
      return;
    }
    if (this.taskNotificationRequeryAwaitingSdkIdle) {
      this.taskNotificationRequeryPending = true;
      this.taskNotificationRequeryPendingDelayMs = 0;
      return;
    }
    if (this.hasQueuedFollowUpDelivery()) {
      this.taskNotificationRequeryPending = true;
      this.taskNotificationRequeryPendingDelayMs = 0;
      return;
    }
    if (this.stateManager.getState().status !== 'idle') {
      this.taskNotificationRequeryPending = true;
      return;
    }
    if (this.isLimitRecoveryPending()) {
      this.taskNotificationRequeryPending = true;
      this.taskNotificationRequeryPendingDelayMs = 0;
      this.scheduleTaskNotificationRequery(1000);
      return;
    }
    if (!this.messageQueue.isRunning() || !this.queryPromise) {
      if (!this.messageQueue.isRunning() && this.queryPromise) {
        this.scheduleTaskNotificationRequery(200);
        return;
      }
      if (this.session.config.queryMode === 'manual') {
        this.logger.warn(
          `task-notification requery: query is not live for manual-mode session ` +
            `${this.session.id}; standing down in favor of the runtime idle-watch backstop`
        );
        return;
      }
      try {
        const started = await this.lifecycleManager.ensureQueryStarted();
        if (started === 'blocked') {
          this.taskNotificationRequeryPending = true;
          this.taskNotificationRequeryPendingDelayMs = 0;
          return;
        }
        if (
          this._isCleaningUp ||
          episodeToken !== this.taskNotificationRequeryEpisodeToken ||
          this.taskNotificationRequerySuppressedGeneration === this.getQueryGeneration()
        ) {
          return;
        }
        if (this.hasQueuedFollowUpDelivery()) {
          this.taskNotificationRequeryPending = true;
          this.taskNotificationRequeryPendingDelayMs = 0;
          return;
        }
        if (this.taskNotificationRequeryAwaitingSdkIdle) {
          this.taskNotificationRequeryPending = true;
          this.taskNotificationRequeryPendingDelayMs = 0;
          return;
        }
        if (this.isLimitRecoveryPending()) {
          this.taskNotificationRequeryPending = true;
          this.taskNotificationRequeryPendingDelayMs = 0;
          this.scheduleTaskNotificationRequery(1000);
          return;
        }
        if (this.stateManager.getState().status !== 'idle') {
          this.taskNotificationRequeryPending = true;
          return;
        }
        this.taskNotificationRequeryInterruptionGeneration = this.getQueryGeneration();
      } catch (error) {
        if (episodeToken !== this.taskNotificationRequeryEpisodeToken) return;
        this.logger.warn(
          `task-notification requery: could not restart the dead query for session ` +
            `${this.session.id}: ${error instanceof Error ? error.message : String(error)}`
        );
        this.handleTaskNotificationRequeryFailure();
        return;
      }
    }
    const issueGate = this.advanceTaskNotificationRequery({ kind: 'attempt-issued' });
    if (issueGate.decision.action === 'escalate') {
      this.clearTaskNotificationRequeryTimer();
      this.taskNotificationRequeryExhausted = true;
      void this.escalateTaskNotificationRequeryExhaustion();
      return;
    }
    if (issueGate.decision.action !== 'issue' || !issueGate.episode) {
      return;
    }
    this.taskNotificationRequeryPending = false;
    this.taskNotificationRequeryPendingDelayMs = null;
    const attempt = issueGate.episode.attempts;
    this.logger.warn(
      `task-notification requery: turn ended on a hollow task-notification result; ` +
        `issuing bare-continue follow-up turn ` +
        `${attempt}/${TASK_NOTIFICATION_REQUERY_MAX_ATTEMPTS} ` +
        `for session ${this.session.id}`
    );
    const continueMessageId = generateUUID();
    this.taskNotificationRequeryContinueMessageId = continueMessageId;
    try {
      await this.messageQueue.enqueueWithId(
        continueMessageId,
        TASK_NOTIFICATION_REQUERY_CONTINUE_MESSAGE,
        true
      );
      const settledQuery = this.queryPromise;
      if (settledQuery) {
        const onSettled = () => this.recoverTaskNotificationRequeryAfterSettlement(episodeToken);
        void settledQuery.then(onSettled, onSettled);
      }
    } catch (error) {
      if (episodeToken !== this.taskNotificationRequeryEpisodeToken) return;
      this.logger.warn(
        `task-notification requery: bare-continue delivery failed for session ${this.session.id}: ` +
          `${error instanceof Error ? error.message : String(error)}`
      );
      if (this.taskNotificationRequeryContinueMessageId === continueMessageId) {
        this.taskNotificationRequeryContinueMessageId = null;
      }
      this.handleTaskNotificationRequeryFailure('delivery-failed');
    }
  }

  private recoverTaskNotificationRequeryAfterSettlement(episodeToken: number): void {
    if (
      this._isCleaningUp ||
      this.taskNotificationRequeryExhausted ||
      episodeToken !== this.taskNotificationRequeryEpisodeToken ||
      this.taskNotificationRequerySuppressedGeneration === this.getQueryGeneration() ||
      this.taskNotificationRequeryBusyInterruptGeneration === this.getQueryGeneration()
    ) {
      return;
    }
    this.taskNotificationRequeryAwaitingSdkIdle = false;
    this.taskNotificationRequeryBusyInterruptGeneration = null;
    this.taskNotificationRequeryPending = true;
    this.taskNotificationRequeryPendingDelayMs = taskNotificationRequeryDelayMs(
      this.taskNotificationRequeryEpisode?.attempts ?? 0
    );
    this.flushPendingTaskNotificationRequery();
  }

  private handleTaskNotificationRequeryFailure(
    signal: 'attempt-failed' | 'delivery-failed' = 'attempt-failed'
  ): void {
    if (this.taskNotificationRequerySuppressedGeneration === this.getQueryGeneration()) return;
    const { decision } = this.advanceTaskNotificationRequery({ kind: signal });
    if (decision.action === 'escalate') {
      this.taskNotificationRequeryExhausted = true;
      void this.escalateTaskNotificationRequeryExhaustion();
      return;
    }
    if (decision.action === 'requery') {
      this.scheduleTaskNotificationRequery(decision.delayMs);
    }
  }

  private async escalateTaskNotificationRequeryExhaustion(): Promise<void> {
    const episode = this.taskNotificationRequeryEpisode;
    if (!episode || episode.closed) return;
    const episodeToken = this.taskNotificationRequeryEpisodeToken;
    if (episode.escalation === 'pending') {
      await this.taskNotificationRequeryEpisodeWrites;
    }
    const attempts = episode.attempts;
    const event = buildTaskNotificationRequeryEscalationEvent({
      sessionId: this.session.id,
      spaceId: this.session.context?.spaceId,
      taskId: this.session.context?.taskId,
      workflowRunId: this.db.spaceSessions?.workflowRunIdForSession(this.session.id),
      attempts,
      episode: episode.episode,
      timestamp: new Date().toISOString(),
    });
    if (!event) {
      this.logger.warn(
        `task-notification requery budget exhausted after ${attempts} attempt(s) for session ` +
          `${this.session.id}; needs attention: no space context resolved, surfacing a ` +
          'recoverable session error'
      );
      await this.surfaceTaskNotificationRequeryExhaustionError(attempts, episodeToken);
      this.finishTaskNotificationRequeryEscalation(episode);
      return;
    }
    this.logger.warn(
      `task-notification requery budget exhausted after ${attempts} attempt(s); needs attention: ` +
        `session=${this.session.id} run=${event.runId} task=${event.taskId}`
    );
    let payload: (typeof event & import('../internal-event-bus.ts').InternalEventPayload) | null =
      null;
    try {
      payload = {
        ...event,
        handledBySpaceService: false,
      } as typeof event & import('../internal-event-bus.ts').InternalEventPayload;
      await this.internalEventBus.publish('space.workflowRun.needsAttention', payload);
      if (!payload.handledBySpaceService) {
        this.logger.warn(
          `task-notification requery: needs-attention escalation had no handler for space ` +
            `${event.spaceId}; surfacing a recoverable session error instead`
        );
        await this.surfaceTaskNotificationRequeryExhaustionError(attempts, episodeToken);
      }
      this.finishTaskNotificationRequeryEscalation(episode);
    } catch (error) {
      if (payload?.handledBySpaceService) {
        this.logger.warn(
          `task-notification requery: needs-attention escalation was delivered to space ` +
            `${event.spaceId} despite a partial publish failure: ` +
            `${error instanceof Error ? error.message : String(error)}`
        );
        this.finishTaskNotificationRequeryEscalation(episode);
        return;
      }
      this.logger.warn(
        `task-notification requery: failed to publish needs-attention escalation: ` +
          `${error instanceof Error ? error.message : String(error)}`
      );
      await this.surfaceTaskNotificationRequeryExhaustionError(attempts, episodeToken);
      this.finishTaskNotificationRequeryEscalation(episode);
    }
  }

  private finishTaskNotificationRequeryEscalation(episode: TaskNotificationRequeryEpisode): void {
    const current = this.taskNotificationRequeryEpisode;
    if (
      current &&
      !current.closed &&
      current.episode === episode.episode &&
      current.escalation === 'pending'
    ) {
      void this.persistTaskNotificationRequeryEpisode({ ...current, escalation: 'done' });
    }
  }

  private async surfaceTaskNotificationRequeryExhaustionError(
    attempts: number,
    episodeToken: number
  ): Promise<void> {
    if (episodeToken !== this.taskNotificationRequeryEpisodeToken) return;
    try {
      await this.errorManager.handleError(
        this.session.id,
        new Error(`task-notification re-query budget exhausted after ${attempts} attempt(s)`),
        ErrorCategory.SYSTEM,
        'A background-task notification could not be delivered to the model after repeated ' +
          'automatic retries. Send a message to continue the session and consume it.',
        this.stateManager.getState(),
        { taskNotificationRequeryAttempts: attempts },
        () => episodeToken === this.taskNotificationRequeryEpisodeToken
      );
    } catch (error) {
      this.logger.warn(
        `task-notification requery: failed to surface exhaustion error: ` +
          `${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  async onSlashCommandsFetched(): Promise<void> {
    await this.slashCommandManager.fetchAndCache();
  }

  async onInitSlashCommands(commands: string[]): Promise<void> {
    await this.slashCommandManager.updateFromInit(commands);
  }

  async onCommandsChanged(commands: string[]): Promise<void> {
    await this.slashCommandManager.updateFromCommandsChanged(commands);
  }

  async onModelsFetched(queryGeneration?: number, attemptToken?: QueryAttemptToken): Promise<void> {
    if (this.isCleaningUp()) {
      this.logger.info(
        `Skipping model discovery during session cleanup in session ${this.session.id}`
      );
      return;
    }
    if (queryGeneration !== undefined && this.getQueryGeneration() !== queryGeneration) {
      this.logger.info(
        `Skipping model discovery for superseded query generation ` +
          `${queryGeneration} (current ${this.getQueryGeneration()}) in session ${this.session.id}`
      );
      return;
    }
    if (!this.queryObject) return;
    try {
      const { getSupportedModelsFromQuery } = await import('../model-service.ts');
      await getSupportedModelsFromQuery(
        this.queryObject,
        this.session.id,
        queryGeneration === undefined && attemptToken === undefined
          ? undefined
          : {
              isLive: () =>
                !this.isCleaningUp() &&
                (queryGeneration === undefined || this.getQueryGeneration() === queryGeneration) &&
                (attemptToken === undefined || attemptToken.isLive()),
            }
      );
    } catch (error) {
      this.logger.warn('Failed to fetch models from SDK:', error);
    }
  }

  async onMarkApiSuccess(
    message: import('@hyperneo/shared/sdk').SDKMessage,
    queryGeneration?: number
  ): Promise<void> {
    if (queryGeneration !== undefined && this.getQueryGeneration() !== queryGeneration) {
      this.logger.info(
        `Skipping API success bookkeeping for superseded query generation ` +
          `${queryGeneration} (current ${this.getQueryGeneration()}) in session ${this.session.id}`
      );
      return;
    }
    this.errorManager.markApiSuccess();
    if (
      message.type === 'result' &&
      !(message as { parent_tool_use_id?: string | null }).parent_tool_use_id &&
      !resultNetworkOutage(message)
    )
      this.networkPause.endOutage();
    if (isSDKResultSuccess(message) && message.is_error !== true) {
      this.authRejected = false;
      this.loginRetriedInTurn = false;
      this.loginRetryPromptUuid = null;
      this.loginAttemptEpoch = null;
      const wasPending = this.rateLimitWatchdog.isPending();
      this.rateLimitWatchdog.reset();
      if (wasPending && this.stateManager.getState().status === 'rate_limit_cooldown') {
        await this.stateManager.setIdle();
      }
    }
  }

  async onRateLimitExhausted(
    errorMessage: string,
    lastUserMessage: { uuid: string; content: string | MessageContent[] } | null,
    hint?: LimitRetryHint,
    queryGeneration?: number
  ): Promise<boolean> {
    return this.rateLimitWatchdog.scheduleRetry(
      errorMessage,
      lastUserMessage,
      hint,
      queryGeneration
    );
  }

  async onResultLimitError(
    errorText: string,
    hint: LimitRetryHint,
    userMessageUuid?: string,
    queryGeneration?: number
  ): Promise<boolean> {
    return this.onRateLimitExhausted(
      errorText,
      this.queryRunner.resolveRetryUserMessage(userMessageUuid),
      hint,
      queryGeneration
    );
  }

  endNetworkOutage(): void {
    this.networkPause.endOutage();
  }

  private loginFacts(): LoginRecoveryFacts {
    return {
      retried: this.loginRetriedInTurn,
      needsLoginAt: this.loginNeedsLoginAt(),
      refresh: this.loginRefreshClock(),
    };
  }

  private loginRefreshClock(): LoginRefreshState {
    return (
      this.runtimeOptions.loginRecovery?.refreshState(this.providerId()) ?? {
        nextRefreshAt: 0,
        attempt: 0,
        lastOutcome: 'none',
      }
    );
  }

  private loginNeedsLoginAt(): number | null {
    return this.runtimeOptions.loginRecovery?.needsLoginAt(this.providerId()) ?? null;
  }

  private createLoginRecoveryPort() {
    const port = this.runtimeOptions.loginRecovery;
    return createLoginRecovery({
      facts: () => this.loginFacts(),
      refresh: () => port?.refresh(this.providerId()) ?? Promise.resolve('skipped' as const),
      enterSignIn: (providerId) => {
        port?.setNeedsLogin(providerId, Date.now());
        const failure = { errorKind: 'credential' as const, message: 'Claude login is required' };
        recordClassifiedProviderFailure(providerId, failure);
      },
      enterTransient: () => {},
      timer: {
        now: () => Date.now(),
        schedule: (run, delayMs) => {
          const timer = setTimeout(run, delayMs);
          timer.unref?.();
          return () => clearTimeout(timer);
        },
        hold: (delayMs, prompt) =>
          this.stateManager.setRateLimitCooldown({
            retryCount: 0,
            maxRetries: 0,
            retryAt: Date.now() + delayMs,
            reason: 'login',
            ...this.takeRestoredSince('login'),
            ...(prompt ? { messageId: prompt.uuid, heldPrompt: prompt } : {}),
          }),
        resume: async (prompt) => {
          this.loginRetriedInTurn = true;
          this.loginRetryPromptUuid = prompt?.uuid ?? null;
          await this.stateManager.setIdle({ suppressDeliveryWaiters: true });
          if (prompt)
            await this.lifecycleManager.startQueryAndEnqueue(
              prompt.uuid,
              prompt.content,
              undefined,
              {
                prepend: true,
              }
            );
        },
        log: (line) => this.logger.info(line),
      },
    });
  }

  private async onCredentialsWritten(providerId: string): Promise<void> {
    if (providerId !== this.providerId() || !this.loginRecovery) return;
    await this.loginRecovery.maybeResume(providerId);
  }

  isLoginHeld(): boolean {
    return this.loginRecovery?.isHeld(this.providerId()) ?? false;
  }

  stopLoginHolds(): void {
    this.stopLoginHold();
  }

  private stopLoginHold(): void {
    if (!this.loginRecovery) return;
    this.loginRecovery.stopAll();
    const state = this.stateManager.getState();
    if (state.status === 'rate_limit_cooldown' && state.reason === 'login')
      void this.stateManager.setIdle().catch(() => {});
  }

  hasLoginRecovery(): boolean {
    return !!this.runtimeOptions.loginRecovery;
  }

  loginCredentialEpoch(): number {
    return this.loginRecovery?.epoch(this.providerId()) ?? 0;
  }

  async onLoginRejected(
    prompt: { uuid: string; content: string | MessageContent[] } | null,
    attemptEpoch?: number
  ) {
    if (!this.loginRecovery) return 'sign_in' as const;
    const plan = await this.loginRecovery.recover(
      this.providerId(),
      prompt,
      this.loginRetriedInTurn,
      attemptEpoch ?? this.loginAttemptEpoch ?? undefined
    );
    if (plan === 'retry') {
      this.loginRetriedInTurn = true;
      this.loginRetryPromptUuid = prompt?.uuid ?? null;
    }
    return plan;
  }

  private async resumeLoginPrompt(prompt: { uuid: string; content: string | MessageContent[] }) {
    this.loginRetriedInTurn = true;
    this.loginRetryPromptUuid = prompt.uuid;
    await this.stateManager.setIdle({ suppressDeliveryWaiters: true });
    await this.lifecycleManager
      .startQueryAndEnqueue(prompt.uuid, prompt.content, undefined, { prepend: true })
      .catch((error: unknown) =>
        this.logger.warn(`Resuming a restored login prompt failed: ${String(error)}`)
      );
  }

  private async enterLoginHoldForWaitingMessage(
    messageUuid: string
  ): Promise<LoginRecoveryPlan | undefined> {
    const stored = this.db
      .getSDKMessageRepo()
      .getStoredPromptsByUuid(this.session.id, messageUuid)[0] as
      | { message?: { content?: unknown } }
      | undefined;
    const content = stored?.message?.content as string | MessageContent[] | undefined;
    return await this.loginRecovery?.recover(
      this.providerId(),
      content === undefined ? null : { uuid: messageUuid, content },
      this.loginRetriedInTurn
    );
  }

  async onNetworkOutage(
    errorText: string,
    prompt: { uuid: string; content: string | MessageContent[] } | null,
    queryGeneration?: number
  ): Promise<boolean> {
    if (queryGeneration !== undefined && this.getQueryGeneration() !== queryGeneration)
      return false;
    await this.networkPause.start(errorText, prompt);
    return true;
  }

  async onResultNetworkOutage(
    errorText: string,
    userMessageUuid?: string,
    queryGeneration?: number
  ): Promise<boolean> {
    return this.onNetworkOutage(
      errorText,
      this.queryRunner.resolveRetryUserMessage(userMessageUuid),
      queryGeneration
    );
  }

  async onProviderAuthRejected(error: string, queryGeneration?: number): Promise<void> {
    if (queryGeneration !== undefined && this.getQueryGeneration() !== queryGeneration) return;
    this.authRejected = true;
    const providerId = this.session.config.provider ?? 'anthropic';
    if (providerId === 'anthropic') return;
    recordClassifiedProviderFailure(providerId, { errorKind: 'credential', message: error });
    if (claimProviderFailureNotice(providerId))
      await this.queryRunner.displayErrorAsAssistantMessage(
        `${getProviderRegistry().get(providerId)?.displayName ?? providerId} key rejected; update it in Providers.`,
        { markAsError: true }
      );
    void this.handleInterrupt({ skipDeferredReplay: true }).catch((interruptError: unknown) =>
      this.logger.warn(`Stopping after a rejected provider key failed: ${String(interruptError)}`)
    );
  }

  desktopControlChain(): FallbackModelEntry[] | null {
    const chain = this.session.metadata.desktopControlChain;
    return chain?.length ? chain : null;
  }

  movesOverloadsAlongDesktopList(): boolean {
    const { provider, model } = this.session.config;
    return !!this.desktopControlChain()?.some(
      (entry) => entry.provider === provider && entry.model === model
    );
  }

  isLimitRecoveryPending(): boolean {
    return this.rateLimitWatchdog.isRecoveryPending();
  }

  setCleaningUp(value: boolean): void {
    this._isCleaningUp = value;
  }

  isRateLimitEpisodeSuperseded(generation: number): boolean {
    return this.rateLimitWatchdog.isSuperseded(generation);
  }

  async driveDeliveryTurn(
    messageUuid: string,
    content: string | MessageContent[],
    _parentToolUseId?: string | null,
    _alreadyConsumed = false,
    claimGuard?: () => boolean,
    signal?: AbortSignal,
    observer?: MessageDeliveryAttemptObserver,
    steer?: boolean
  ): Promise<DriveTurnOutcome> {
    return this.admitDelivery({
      messageUuid,
      content: await this.applyAutoCompactCommand(content),
      claimGuard,
      signal,
      observer,
      steer,
    });
  }

  private async applyAutoCompactCommand(
    content: string | MessageContent[]
  ): Promise<string | MessageContent[]> {
    const { harness, toolProfile } = this.session.config;
    if (isOxapHarness(harness) || toolProfile === 'desktop') return content;
    const command = parseAutoCompactCommand(content);
    if (!command) return content;
    if (command.kind === 'set') {
      await this.updateConfig({ autoCompactWindow: command.window });
      if (this.stateManager.getState().status === 'processing')
        await this.queryObject?.applyFlagSettings?.({ autoCompactWindow: command.window ?? null });
    }
    return AUTO_COMPACT_COMMAND;
  }

  private async applySessionProviderPlan(
    registry: ProviderRegistry,
    pinned: string | undefined
  ): Promise<DeliveryOutcome | null> {
    const record = pinned ? this.db.providers.getProviderByProviderId(pinned) : null;
    const plan = await planSessionProvider(
      {
        wanted: record?.displayName ?? pinned ?? 'anthropic',
        wantedRemoved: !!pinned && !record && !isBuiltInProviderId(pinned),
        pinned: pinned !== undefined,
        model: this.session.config.model || 'sonnet',
        settings: this.db.getGlobalSettings(),
      },
      sdkFallbackProviders(registry.getAll(), (id) => this.db.providers.getProviderByProviderId(id))
    );
    if (plan.kind === 'fail') {
      if (this.providerNoticeShown !== plan.notice) {
        this.providerNoticeShown = plan.notice;
        await this.queryRunner.displayErrorAsAssistantMessage(plan.notice, { markAsError: true });
      }
      throw new MessageDeliveryTerminalTurnError(plan.notice, 'provider_off');
    }
    if (plan.kind === 'wait') {
      if (this.providerNoticeShown !== plan.notice) {
        this.providerNoticeShown = plan.notice;
        await this.queryRunner.displayErrorAsAssistantMessage(plan.notice, { markAsError: false });
      }
      return {
        outcome: 'blocked',
        retryAt: Date.now() + NO_PROVIDER_RETRY_MS,
        reason: 'no_provider',
      };
    }
    await refreshModels(undefined, { allowPartial: true });
    const moved = await this.modelSwitchHandler.switchModel(
      plan.model,
      plan.provider,
      false,
      undefined,
      true
    );
    if (!moved.success) throw new MessageDeliveryTerminalTurnError(moved.error ?? plan.provider);
    this.providerNoticeShown = null;
    return null;
  }

  private async admitDelivery(args: {
    messageUuid: string;
    content: string | MessageContent[];
    parentToolUseId?: string | null;
    claimGuard?: () => boolean;
    signal?: AbortSignal;
    observer?: MessageDeliveryAttemptObserver;
    steer?: boolean;
  }): Promise<DeliveryOutcome> {
    type DeliveryAdmissionResult =
      | DeliveryOutcome
      | {
          outcome: 'driving';
          acknowledgment: Promise<void>;
          consumedUuids: string[];
          steering?: true;
        };

    const { messageUuid, content, claimGuard, signal, observer } = args;

    const boundary = await admitAcrossContextClearBoundary(this.session.id, signal, () =>
      withSessionLock(
        this.session.id,
        async (): Promise<DeliveryAdmissionResult> => {
          throwIfDeliveryAborted(signal);
          if (this.db.getSession(this.session.id)?.status === 'archived') {
            throw new MessageDeliveryTerminalTurnError('Session is archived');
          }
          if (isOxapHarness(this.session.config.harness)) {
            const delivery = this.db
              .getSDKMessageRepo()
              .getDeliveryContent(this.session.id, messageUuid);
            if (
              delivery?.sendStatus === 'submitted' &&
              !this.queryObject?.hasPendingSteer?.(messageUuid) &&
              !this.messageQueue.hasYielded(messageUuid)
            ) {
              const reason =
                'Codex message was submitted before recovery; its outcome is unknown and it will not be resent automatically.';
              const failure = new MessageDeliveryTerminalTurnError(
                reason,
                'uncertain_oap_submission'
              );
              const failedId = await this.db.writeSDKMessage(
                'markDeliveryFailedByUuid',
                this.session.id,
                messageUuid
              );
              if (failedId) {
                await this.internalEventBus.publish('messages.statusChanged', {
                  sessionId: this.session.id,
                  messageIds: [failedId],
                  status: 'failed',
                });
              }
              await this.errorManager.handleError(
                this.session.id,
                failure,
                ErrorCategory.SESSION,
                reason
              );
              throw failure;
            }
          }
          if (this.recoverDesktopHandoff())
            return {
              outcome: 'blocked',
              retryAt: Date.now() + MESSAGE_DELIVERY_PARK_MS,
              reason: 'context_clear_boundary',
            };
          const pinned = (this.session.config.provider as string | undefined)?.trim() || undefined;
          if (pinned === 'acp') {
            const message =
              'ACP session providers have been retired. Choose another provider for this session.';
            await this.queryRunner.displayErrorAsAssistantMessage(message, { markAsError: true });
            throw new MessageDeliveryTerminalTurnError(message, 'provider_retired');
          }
          const registry = initializeProviders();
          if (
            !isOxapHarness(this.session.config.harness) &&
            (pinned || !registry.has('anthropic'))
          ) {
            await waitForOptionalProviderRegistration(registry, pinned !== undefined);
            const { provider } = await resolveAvailableQueryProvider(
              registry,
              this.session.config.model || 'sonnet',
              pinned
            );
            if (!provider || !(await isProviderOn(provider))) {
              const blocked = await this.applySessionProviderPlan(registry, pinned);
              if (blocked) return blocked;
            } else {
              this.providerNoticeShown = null;
            }
          }
          if (this.isCleaningUp()) return { outcome: 'aborted' };
          if (claimGuard && !claimGuard()) return { outcome: 'aborted' };

          if (this.isWaitingForInput()) {
            return {
              outcome: 'blocked',
              retryAt: Date.now() + MESSAGE_DELIVERY_PARK_MS,
              reason: 'sdk_resume_choice',
            };
          }

          if (this.rateLimitWatchdog.isRecoveryPending()) {
            const retryAt = this.rateLimitWatchdog.isManualRecoveryPause()
              ? Date.now() + MANUAL_RECOVERY_PARK_MS
              : Math.max(
                  Date.now() + MESSAGE_DELIVERY_PARK_MS,
                  this.rateLimitWatchdog.getState().retryAt ?? 0
                );
            return { outcome: 'blocked', retryAt, reason: 'limit_recovery' };
          }

          const latchedUntil =
            this.queryRunner instanceof QueryRunner ? this.queryRunner.failureLatchedUntil() : null;
          if (latchedUntil !== null) {
            return { outcome: 'blocked', retryAt: latchedUntil, reason: 'query_failure_cooldown' };
          }

          if (this.networkPause.isActive()) await this.resumeNetworkPauseFor(messageUuid);

          if (this.isLoginHeld()) {
            await this.loginRecovery?.hold(this.providerId(), { uuid: messageUuid, content });
            return { outcome: 'blocked', retryAt: Date.now() + LOGIN_HOLD_PARK_MS };
          }

          if (this.loginNeedsLoginAt() !== null) {
            const plan = await this.enterLoginHoldForWaitingMessage(messageUuid);
            if (plan !== 'retry')
              return { outcome: 'blocked', retryAt: Date.now() + LOGIN_HOLD_PARK_MS };
          }

          if (!this.messageQueue.isRunning() || this.hasStaleAnthropicQuery()) {
            const startResult = await this.lifecycleManager.ensureQueryStarted(signal);
            if (startResult === 'blocked') {
              return {
                outcome: 'blocked',
                retryAt: Date.now() + MESSAGE_DELIVERY_PARK_MS,
                reason: 'sdk_resume_choice',
              };
            }
            throwIfDeliveryAborted(signal);
            if (this.isCleaningUp()) return { outcome: 'aborted' };
            if (claimGuard && !claimGuard()) return { outcome: 'aborted' };
          }

          const loaded = this.db
            .getSDKMessageRepo()
            .getDeliveryContent(this.session.id, messageUuid);
          if (!loaded || (loaded.sendStatus !== 'enqueued' && loaded.sendStatus !== 'submitted')) {
            return { outcome: 'aborted' };
          }

          const existing = this.messageQueue.waitForPendingOrInFlight(messageUuid);
          if (
            existing &&
            this.messageQueue.hasYielded?.(messageUuid) &&
            !this.deliveryContentMatches(existing.content, content)
          ) {
            return { outcome: 'aborted' };
          }

          if (this.queryObject?.hasPendingSteer?.(messageUuid))
            return { outcome: 'blocked', retryAt: Date.now() + MESSAGE_DELIVERY_PARK_MS };
          const steerText = args.steer && !existing ? flattenDeliveryText(content) : null;
          if (steerText && !oxapCompactCommand(steerText, false)) {
            const acknowledgment = this.queryObject?.steer?.({
              type: 'user',
              uuid: messageUuid as SDKUserMessage['uuid'],
              session_id: this.session.id,
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
              },
            });
            if (acknowledgment)
              return {
                outcome: 'driving',
                acknowledgment,
                consumedUuids: [messageUuid],
                steering: true,
              };
          }
          let acknowledgment: Promise<void>;
          if (existing && this.deliveryContentMatches(existing.content, content)) {
            acknowledgment = existing.acknowledgment;
          } else {
            if (existing) {
              this.messageQueue.remove(messageUuid);
              this.messageQueue.acknowledgeYielded(messageUuid, this.getQueryGeneration());
            }
            acknowledgment = this.messageQueue.admitWithId(messageUuid, content, false, {
              durable: true,
            });
          }

          if (this.loginRetryPromptUuid !== null && this.loginRetryPromptUuid !== messageUuid) {
            this.loginRetryPromptUuid = null;
            this.loginRetriedInTurn = false;
          }
          this.loginAttemptEpoch = this.loginRecovery?.epoch(this.providerId()) ?? null;
          observer?.reportStage('query_ready', { generation: this.getQueryGeneration() });
          return { outcome: 'driving', acknowledgment, consumedUuids: [messageUuid] };
        },
        signal
      )
    );

    if (boundary.kind === 'boundary_wait') {
      return {
        outcome: 'blocked',
        retryAt: Date.now() + MESSAGE_DELIVERY_PARK_MS,
        reason: 'context_clear_boundary',
      };
    }

    const admission = boundary.result;
    if (admission.outcome !== 'driving') {
      return admission;
    }

    const timeoutMs = deliveryConsumptionTimeoutOrDefault();
    const ackWaitStartedAt = Date.now();
    let ackTimedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const aborted = waitForDeliveryAbort(signal);
    const admissionTimeout = (): Promise<never> =>
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          ackTimedOut = true;
          reject(
            new MessageDeliveryRecoverableTurnError(
              'Delivery not consumed within timeout',
              'admission_timeout'
            )
          );
        }, timeoutMs);
      });
    try {
      await Promise.race([
        admission.acknowledgment,
        ...(admission.steering ? [] : [admissionTimeout()]),
        aborted.promise,
      ]);
      deliveryMetrics.recordAckWait(Date.now() - ackWaitStartedAt, 'acknowledged');
    } catch (error) {
      if (ackTimedOut) {
        deliveryMetrics.recordAckWait(Date.now() - ackWaitStartedAt, 'ack_timeout');
        if (this.messageQueue.hasYielded?.(messageUuid)) {
          await withSessionLock(this.session.id, async () => {
            await this.markDeliveryConsumed(admission.consumedUuids);
            await this.publishToolResultConsumed(this.session.id, admission.consumedUuids);
            signalDeliveryConsumed(this.session.id, messageUuid);
          });
        } else {
          this.messageQueue.remove?.(messageUuid);
        }
      }
      if (ackTimedOut || !this.isDeliveryConsumed(messageUuid)) throw error;
    } finally {
      clearTimeout(timeoutId);
      aborted.cancel();
    }

    await withSessionLock(this.session.id, async () => {
      await this.markDeliveryConsumed(admission.consumedUuids);
      await this.publishToolResultConsumed(this.session.id, admission.consumedUuids);
      for (const uuid of admission.consumedUuids) {
        signalDeliveryConsumed(this.session.id, uuid);
      }
    });

    if (claimGuard && !claimGuard()) {
      return { outcome: 'aborted' };
    }

    observer?.reportStage('sdk_admitted', { generation: this.getQueryGeneration() });
    return { outcome: 'completed' };
  }

  private async publishToolResultConsumed(sessionId: string, uuids: string[]): Promise<void> {
    for (const uuid of uuids) {
      const row = this.db.getMessageByStatusAndUuid?.(sessionId, 'consumed', uuid);
      if (!row || row.type !== 'user') continue;
      const content = Array.isArray(row.message.content) ? row.message.content : [];
      for (const block of content) {
        if (block.type !== 'tool_result') continue;
        await this.internalEventBus
          .publish('sdk.toolUse.consumed', {
            sessionId,
            toolUseId: block.tool_use_id,
            timestamp: Date.now(),
          })
          .catch(() => {});
      }
    }
  }

  async settleSkippedDelivery(messageUuid: string): Promise<void> {
    await withSessionLock(this.session.id, () =>
      this.stateManager.clearQueuedIfOwnedBy(messageUuid).then(() => undefined)
    );
  }

  isWaitingForInput(): boolean {
    if (this.stateManager.getState().status === 'waiting_for_input') return true;
    try {
      return !!this.db
        .getSDKMessageRepo()
        ?.hasUnresolvedHyperNeoAction(this.session.id, 'sdk_resume_choice');
    } catch {
      return false;
    }
  }

  async deliverChatMessage(messageUuid: string): Promise<void> {
    await withSessionLock(this.session.id, async () => {
      if (this.db.getSession(this.session.id)?.status === 'archived') {
        const failedDbId = await this.db.writeSDKMessage(
          'markDeliveryFailedByUuid',
          this.session.id,
          messageUuid
        );
        if (failedDbId) {
          void this.internalEventBus
            .publish('messages.statusChanged', {
              sessionId: this.session.id,
              messageIds: [failedDbId],
              status: 'failed',
            })
            .catch(() => {});
        }
        throw new Error(`Session ${this.session.id} is archived`);
      }
      try {
        await deliverMessage(this.db.getJobQueueRepo(), this.session.id, messageUuid, {
          origin: 'chat',
        });
      } catch (err) {
        if (!(err instanceof DeliveryEnqueueRejectedError)) throw err;
        const failedDbId = await this.db.writeSDKMessage(
          'markDeliveryFailedByUuid',
          this.session.id,
          messageUuid
        );
        if (failedDbId) {
          void this.internalEventBus
            .publish('messages.statusChanged', {
              sessionId: this.session.id,
              messageIds: [failedDbId],
              status: 'failed',
            })
            .catch(() => {});
        }
        throw err;
      }
      const status = this.stateManager.getState().status;
      if (status === 'rate_limit_cooldown') {
        this.rateLimitWatchdog.cancel();
      } else {
        const activeDeliveries =
          this.db.getJobQueueRepo?.().activeDeliveryMessageUuids?.(this.session.id) ??
          new Set<string>();
        activeDeliveries.delete(messageUuid);
        const midTurn = this.messageQueue.isRunning() && status === 'processing';
        if (!midTurn && activeDeliveries.size === 0) this.rateLimitWatchdog.cancel();
      }
      try {
        await this.stateManager.setQueuedIfIdle(messageUuid);
      } catch (error) {
        this.logger.warn('Queued-state publication failed after durable insertion:', error);
      }
    });
  }

  private isDeliveryConsumed(messageUuid: string): boolean {
    return (
      this.db.getSDKMessageRepo().getDeliveryContent(this.session.id, messageUuid)?.sendStatus ===
      'consumed'
    );
  }

  private async markDeliveryConsumed(uuids: string[]): Promise<void> {
    const flippedIds = await this.db.writeSDKMessage(
      'markDeliveryConsumedByUuids',
      this.session.id,
      uuids
    );
    if (flippedIds.length > 0) {
      const now = Date.now();
      for (const dbId of flippedIds) {
        await this.db.updateMessageTimestamp(dbId, now);
      }
      void this.internalEventBus
        .publish('messages.statusChanged', {
          sessionId: this.session.id,
          messageIds: flippedIds,
          status: 'consumed',
        })
        .catch(() => {});
    }
  }

  private deliveryContentMatches(
    queued: string | MessageContent[],
    expected: string | MessageContent[]
  ): boolean {
    return JSON.stringify(queued) === JSON.stringify(expected);
  }

  async reconcileStrandedDeliveries(owner?: IdleOwnerScope): Promise<number> {
    try {
      return await this.runReconcileStrandedDeliveries(owner);
    } catch (error) {
      this.logger.warn('reconcileStrandedDeliveries failed:', error);
      await this.errorManager
        .handleError(
          this.session.id,
          error instanceof Error ? error : new Error(String(error)),
          ErrorCategory.SYSTEM,
          'Background delivery recovery failed; a message may be stuck. Try resending it.'
        )
        .catch(() => {});
      return 0;
    }
  }

  private async runReconcileStrandedDeliveries(owner?: IdleOwnerScope): Promise<number> {
    if (this.recoverDesktopHandoff()) return 0;
    const jobQueue = this.db.getJobQueueRepo?.();
    if (!jobQueue) return 0;
    const status = this.stateManager.getState().status;
    if (decideReconcileAdmission({ processingStatus: status }).action === 'skip') {
      return 0;
    }
    if (this.networkPause.isActive()) return 0;

    const heldInMemory = (uuid: string) =>
      this.messageQueue.isRunning() && this.messageQueue.hasPendingOrInFlight(uuid);
    const reEnqueued = await withSessionLock(this.session.id, async () => {
      const enqueued = await this.readUnchangedDeliveries('enqueued', owner);
      if (!enqueued) return 0;
      const stranded = selectStrandedDeliveries(
        enqueued.messages,
        new Set(enqueued.active),
        heldInMemory
      );
      for (const uuid of stranded) {
        await deliverMessage(jobQueue, this.session.id, uuid, { origin: 'recovery' });
        void this.stateManager.setQueuedIfIdle(uuid).catch(() => {});
      }
      return stranded.length;
    });
    let settled = 0;
    await withSessionLock(this.session.id, async () => {
      const submitted = await this.readUnchangedDeliveries('submitted', owner);
      if (!submitted) return;
      const staleSubmitted = selectStaleSubmittedDeliveries(
        submitted.messages,
        new Set(submitted.active)
      );
      for (const uuid of staleSubmitted) {
        if (!submitted.isUnchanged()) break;
        if (heldInMemory(uuid)) continue;
        const dbId = await this.db.writeSDKMessage(
          'markDeliveryFailedByUuid',
          this.session.id,
          uuid
        );
        if (dbId) {
          settled++;
          void this.internalEventBus
            .publish('messages.statusChanged', {
              sessionId: this.session.id,
              messageIds: [dbId],
              status: 'failed',
            })
            .catch(() => {});
        }
      }
    });
    if (reEnqueued > 0 || settled > 0) {
      this.logger.info(
        `reconcileStrandedDeliveries: re-enqueued ${reEnqueued}, settled ${settled} stale submitted.`
      );
    }
    return reEnqueued + settled;
  }

  private async readUnchangedDeliveries(status: SendStatus, owner?: IdleOwnerScope) {
    const fence = owner ?? this.stateManager.getCurrentIdleOwner();
    const processing = this.stateManager.getState().status;
    const isUnchanged = () =>
      this.stateManager.isIdleOwnerCurrent(fence) &&
      this.stateManager.getState().status === processing &&
      !this.networkPause.isActive();
    if (!isUnchanged()) return null;
    const rows = await gatewayFor(this.operationDatabase).run(readDeliveryReconcile, {
      sessionId: this.session.id,
      status,
    });
    return isUnchanged() ? { ...rows, isUnchanged } : null;
  }

  private agentChildProcesses(): AgentChildProcessRepository | null {
    try {
      return (this.agentChildRepo ??= new AgentChildProcessRepository(this.db.getDatabase()));
    } catch {
      return null;
    }
  }

  private persistAgentChild(pid: number, proc: TrackedAgentProcess): void {
    this.agentChildProcesses()
      ?.record({
        pid,
        sessionId: this.session.id,
        command: (proc as unknown as ChildProcess).spawnfile ?? '',
        startedAt: Date.now(),
        daemonPid: process.pid,
      })
      .catch((error: unknown) =>
        this.logger.warn('Failed to persist the agent child pid for crash cleanup:', error)
      );
  }

  private forgetAgentChild(pid: number): void {
    this.agentChildProcesses()
      ?.forget(pid)
      .catch(() => {});
  }

  trackAgentProcess(proc: TrackedAgentProcess): void {
    const pid = proc.pid;
    if (typeof pid !== 'number' || pid <= 0) {
      const entry: NoPidTrackedProcess = { proc };
      const noPidExitPromise = new Promise<void>((resolve) => {
        proc.once('exit', () => {
          const handleIdx = this.noPidAgentProcesses.indexOf(entry);
          if (handleIdx >= 0) {
            if (entry.forceKillTimer) clearTimeout(entry.forceKillTimer);
            this.noPidAgentProcesses.splice(handleIdx, 1);
          }
          resolve();
        });
      });
      entry.exitPromise = noPidExitPromise;
      this.noPidAgentProcesses.push(entry);
      this.updateProcessExitedPromise();
      return;
    }

    this.clearForceKillTimer(pid);
    this.recentlyExitedAgentRootPids.delete(pid);
    this.trackedAgentProcesses.set(pid, proc);
    this.persistAgentChild(pid, proc);

    const exitPromise = new Promise<void>((resolve) => {
      proc.once('exit', () => {
        this.clearForceKillTimer(pid);
        if (this.trackedAgentProcesses.get(pid) === proc) {
          this.forgetAgentChild(pid);
          this.trackedAgentProcesses.delete(pid);
          this.trackedAgentProcessExitPromises.delete(pid);
          this.recentlyExitedAgentRootPids.set(pid, Date.now());
        }
        resolve();
      });
    });
    this.trackedAgentProcessExitPromises.set(pid, exitPromise);
    this.updateProcessExitedPromise();
  }

  *getTrackedAgentRootPids(): Iterable<number> {
    this.expireRecentlyExitedAgentRootPids();
    yield* this.trackedAgentProcesses.keys();
    yield* this.recentlyExitedAgentRootPids.keys();
  }

  getTrackedAgentRootPidsSplit(): { live: number[]; exited: number[] } {
    this.expireRecentlyExitedAgentRootPids();
    return {
      live: [...this.trackedAgentProcesses.keys()],
      exited: [...this.recentlyExitedAgentRootPids.keys()],
    };
  }

  getExitedRootPidTimestamps(): Map<number, number> {
    this.expireRecentlyExitedAgentRootPids();
    return new Map(this.recentlyExitedAgentRootPids);
  }

  snapshotTrackedAgentProcesses(): Array<[number, TrackedAgentProcess]> {
    return [...this.trackedAgentProcesses];
  }

  terminateTrackedAgentProcesses(options?: {
    forceDelayMs?: number;
    processes?: Array<[number, TrackedAgentProcess]>;
    noPidProcesses?: NoPidTrackedProcess[];
  }): void {
    const forceDelayMs = options?.forceDelayMs ?? 2000;
    const processSnapshot = options?.processes ?? [...this.trackedAgentProcesses];

    const noPidSnapshot = options?.noPidProcesses ?? [...this.noPidAgentProcesses];
    this.signalNoPidTrackedProcesses(noPidSnapshot, 'SIGTERM');
    for (const entry of noPidSnapshot) {
      if (!this.noPidAgentProcesses.includes(entry)) continue;
      const timer = setTimeout(() => {
        entry.forceKillTimer = undefined;
        this.signalNoPidTrackedProcess(entry, 'SIGKILL');
      }, forceDelayMs);
      timer.unref?.();
      entry.forceKillTimer = timer;
    }

    if (processSnapshot.length === 0) return;

    this.signalTrackedAgentProcesses(processSnapshot, 'SIGTERM');
    for (const [pid, proc] of processSnapshot) {
      if (this.trackedAgentProcesses.get(pid) !== proc) continue;
      this.clearForceKillTimer(pid);
      this.scheduleForceKill(pid, proc, forceDelayMs);
    }
  }

  snapshotNoPidTrackedProcesses(): NoPidTrackedProcess[] {
    return [...this.noPidAgentProcesses];
  }

  private signalNoPidTrackedProcesses(
    entries: NoPidTrackedProcess[],
    signal: NodeJS.Signals
  ): void {
    for (const entry of entries) {
      if (!this.noPidAgentProcesses.includes(entry)) continue;
      this.signalNoPidTrackedProcess(entry, signal);
    }
  }

  private signalNoPidTrackedProcess(entry: NoPidTrackedProcess, signal: NodeJS.Signals): void {
    if (entry.forceKillTimer) {
      clearTimeout(entry.forceKillTimer);
      entry.forceKillTimer = undefined;
    }
    try {
      entry.proc.kill?.(signal);
    } catch {}
  }

  private scheduleForceKill(pid: number, proc: TrackedAgentProcess, forceDelayMs: number): void {
    const timer = setTimeout(() => {
      this.forceKillTimers.delete(pid);
      this.signalTrackedAgentProcesses([[pid, proc]], 'SIGKILL');
    }, forceDelayMs);
    timer.unref?.();
    this.forceKillTimers.set(pid, timer);
  }

  private clearForceKillTimer(pid: number): void {
    const timer = this.forceKillTimers.get(pid);
    if (!timer) return;
    clearTimeout(timer);
    this.forceKillTimers.delete(pid);
  }

  private signalTrackedAgentProcesses(
    processes: Array<[number, TrackedAgentProcess]>,
    signal: NodeJS.Signals
  ): void {
    for (const [pid, proc] of processes) {
      if (this.trackedAgentProcesses.get(pid) !== proc) continue;

      if (process.platform !== 'win32' && pid > 0) {
        try {
          process.kill(-pid, signal);
        } catch {}
      }

      const signaled = this.signalTrackedAgentProcess(pid, proc, signal);
      if (signal === 'SIGKILL' && signaled) {
        this.trackedAgentProcesses.delete(pid);
        this.trackedAgentProcessExitPromises.delete(pid);
        this.recentlyExitedAgentRootPids.set(pid, Date.now());
        this.updateProcessExitedPromise();
      }
    }
  }

  private signalTrackedAgentProcess(
    pid: number,
    proc: TrackedAgentProcess,
    signal: NodeJS.Signals
  ): boolean {
    try {
      if (typeof proc.kill === 'function') {
        return proc.kill(signal) !== false;
      }
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  private updateProcessExitedPromise(): void {
    const noPidPromises = this.noPidAgentProcesses.flatMap((entry) =>
      entry.exitPromise ? [entry.exitPromise] : []
    );
    const exitPromises = [...this.trackedAgentProcessExitPromises.values(), ...noPidPromises];
    this.processExitedPromise =
      exitPromises.length > 0 ? Promise.all(exitPromises).then(() => {}) : null;
  }

  refreshProcessExitedPromise(): void {
    this.updateProcessExitedPromise();
  }

  resetProcessExitedPromise(): void {
    this.processExitedPromise = null;
  }

  private expireRecentlyExitedAgentRootPids(now = Date.now()): void {
    for (const [pid, exitedAt] of this.recentlyExitedAgentRootPids) {
      if (now - exitedAt > RECENTLY_EXITED_ROOT_PID_RETENTION_MS) {
        this.recentlyExitedAgentRootPids.delete(pid);
      }
    }
  }

  cleanupEventSubscriptions(): void {
    this.eventSubscriptionSetup.cleanup();
  }

  async clearModelsCache(): Promise<void> {
    const { clearModelsCache } = await import('../model-service.ts');
    clearModelsCache(this.session.id);
  }

  async clearStuckProcessingState(messageUuid: string): Promise<boolean> {
    return await withSessionLock(this.session.id, async () => {
      const state = this.stateManager.getState();
      if (state.status !== 'processing' || state.messageId !== messageUuid) return false;
      if (this.hasLiveQuery()) return false;
      this.logger.warn(
        `delivery: clearing stuck processing state (messageId=${messageUuid}) after terminal ` +
          `delivery failure — no live query owns the turn; resetting so the session accepts ` +
          `new messages`
      );
      try {
        const resetResult = await this.resetQuery({ restartQuery: false });
        if (!resetResult.success) {
          this.logger.warn(
            `delivery: stuck-state reset reported failure: ${resetResult.error ?? 'unknown'}`
          );
          return false;
        }
      } catch (resetError) {
        this.logger.warn('delivery: stuck-state reset failed:', resetError);
        return false;
      }
      return true;
    });
  }

  async cleanup(): Promise<void> {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    this.messageHandler.cancelSuppressedResultWait();
    this.resetTaskNotificationRequery();
    for (const unsub of this.deliveryErrorSubs) {
      try {
        unsub();
      } catch {}
    }
    this.deliveryErrorSubs.length = 0;
    this.rateLimitWatchdog.destroy();
    this.networkPause.stop();
    for (const unsubscribe of this.loginUnsubscribes) unsubscribe();
    this.loginUnsubscribes = [];
    this.loginRecovery?.stopAll();
    await this.lifecycleManager.cleanup();
  }
}
