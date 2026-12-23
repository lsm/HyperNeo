import { getDeliveryConfig, readConfigFamily } from './lib/config-file.ts';
import { scheduleUniqueJob } from './storage/repositories/job-enqueue-writes.ts';
import type { NeoAttentionEvent } from './lib/neo/attention/decide.ts';
import { NEO_FRONT_INFERENCE } from './lib/job-queue-constants.ts';
import { NEO_DRIVER_REFRESH } from './lib/neo/driver-refresh.ts';
import {
  WORK_TRANSCRIPT_REFRESH,
  createTranscriptRefreshHandler,
  scheduleTranscriptRefresh,
} from './lib/drivers/transcript-refresh.ts';
import { createPeerPairRoute } from './routes/neo-peer.ts';
import { collectDaemonScratch } from './lib/drivers/daemon-scratch.ts';
import {
  readClaudeDesktopRecords,
  type ClaudeRecordCache,
} from './lib/drivers/claude-desktop-adapter.ts';
import { getAvailableModels, setProviderRepository } from './lib/model-service.ts';
import { createCodexSetupHost } from './lib/drivers/codex-setup-host.ts';
import { createCodexSetup } from './lib/drivers/codex-setup.ts';
import { stopProjectMirror } from './lib/neo/packs/coding/project-mirror-async.ts';
import {
  GitHubWatchInventory,
  reportGitHubWatchHealth,
} from './lib/external-events/github/github-watch-inventory.ts';
import { CodingPrLedgerRepository } from './lib/neo/packs/coding/pr-ledger.ts';
import { desktopContextHandoffReads } from './storage/repositories/desktop-context-handoff-worker.ts';
import { restartRecoveryReads } from './storage/repositories/sdk-message-repository.ts';
import { createSessionScheduleFire } from './lib/scheduler/session-schedule-fire.ts';
import { createScheduleDelivery } from './lib/scheduler/session-schedule-delivery.ts';
import type { TaskCore } from '@hyperneo/shared/types/task-core';
import { startSessionDoor } from './lib/messaging/session-door.ts';
import { stampActiveAttempt } from './lib/tasks/direct-attempt-flag.ts';
import { homedir } from 'os';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { codexStatePath } from './storage/codex-desktop-read.ts';
import type { Config } from './config.ts';
import type { WebSocketData } from './types/websocket.ts';
import { createHttpWsServer, type ServerHandle } from './lib/runtime-server/index.ts';
import { releaseFailedStartup } from './lib/startup-cleanup.ts';
import { createPairRoute } from './lib/pairing/pair-route.ts';
import { createSetupRoute, mintSetupToken, type SetupLink } from './lib/pairing/setup-token.ts';
import { createSetupLinkOperation } from './lib/pairing/setup-link-operation.ts';
import { createLaterLinks } from './lib/pairing/later-device-link.ts';
import { createPair2Route } from './lib/pairing/pair2-route.ts';
import { createJoinRoute, judgeJoinTransport } from './lib/pairing/join-route.ts';
import {
  createRelayDeviceEnrollmentHandler,
  relayEnrollmentFor,
} from './lib/relay/relay-enrollment.ts';
import { createRelayHttp } from './lib/relay/relay-routes.ts';
import { createAskMarkdownHandler } from './lib/neo/ask-markdown.ts';
import { createRequestGuard } from './lib/pairing/origin-host.ts';
import { createUpgradeAuthenticator, type UpgradeIdentity } from './lib/pairing/upgrade-auth.ts';
import { startPairingExpiry } from './lib/pairing/pairing-expiry.ts';
import { ensureLocalCredential } from './lib/pairing/local-credential.ts';
import { createMessageImageHandler } from './lib/rpc-handlers/message-image-route.ts';
import {
  createAttachmentUpload,
  stagedAttachmentDirectory,
} from './lib/rpc-handlers/attachment-upload-route.ts';
import { createAgentReadGuard } from './lib/pairing/agent-read.ts';
import { daemonPairingLimiter } from './lib/pairing/pairing-limiter.ts';
import { daemonPairWaits } from './lib/pairing/pair-waits.ts';
import { DevicePairingRepository } from './storage/repositories/device-pairing-repository.ts';
import { Database } from './storage/database.ts';
import { migrateSessionToolSelections } from './storage/repositories/session-tool-selection-migration.ts';
import { SessionManager } from './lib/session-manager.ts';
import {
  hasRuntimeWorkerOperations,
  isWorkflowSubSessionIdentity,
} from './lib/session/sub-session-identity.ts';
import { AuthManager } from './lib/auth-manager.ts';
import { SettingsManager } from './lib/settings-manager.ts';
import { StateProjectionService } from './lib/state-projection-service.ts';
import { BUILD_METADATA } from './lib/build-metadata.ts';
import { runtimeUrl, writeRuntimeDescriptor } from './lib/runtime-descriptor.ts';
import { pairingRequestReads } from './storage/repositories/pairing-request-repository.ts';
import { createClientEventBridge } from './lib/client-event-bridge.ts';
import {
  MAX_GITHUB_POLLING_INTERVAL_SECONDS,
  MessageHub,
  MessageHubRouter,
} from '@hyperneo/shared';
import type { ProviderRecord } from '@hyperneo/shared';
import type { Provider, ProviderCredentials } from '@hyperneo/shared/provider';
import { isOxapHarness } from '@hyperneo/shared/types/oxap-harnesses';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  createDaemonInternalEventBus,
  type DaemonInternalEventMap,
  type InternalEventBus,
} from './lib/internal-event-bus.ts';
import {
  createInternalCommandBus,
  type DaemonCommandMap,
  type InternalCommandBus,
} from './lib/internal-command-bus.ts';
import { createInternalQueryBus, type DaemonQueryMap } from './lib/internal-query-bus.ts';
import { clearCacheAndNotifyProvidersChanged } from './lib/rpc-handlers/auth-handlers.ts';
import { CLAUDE_DESKTOP_SESSIONS } from './lib/rpc-handlers/family-operations/drivers.ts';
import { emitChanged } from './lib/rpc-handlers/app-mcp-handlers.ts';
import { setupRPCHandlers } from './lib/rpc-handlers/index.ts';
import { DaemonExtensions } from './lib/extensions/contract.ts';
import { isSpaceEnabled, registerSchemaExtension } from './storage/schema/extensions.ts';
import { contributeDefaultOperations } from './lib/operations/database-catalog.ts';
import { connectedDeviceReads } from './storage/repositories/connected-device-read.ts';
import { applyProviderModelAllowlistsToEnv } from './lib/rpc-handlers/settings-handlers.ts';
import { WebSocketServerTransport } from './lib/websocket-server-transport.ts';
import { createWebSocketHandlers } from './routes/setup-websocket.ts';
import {
  ExternalEventService,
  routeExternalEventPublisher,
  SessionExternalEventStore,
  ingestSessionEvent,
} from './lib/external-events/index.ts';
import type { ExternalEventStore } from '../../space/src/external-events/external-event-store.ts';
import {
  mailSessionEvent,
  type SessionEventDelivery,
} from './lib/external-events/session-event-delivery.ts';
import { readLatestSessionPrState } from './lib/external-events/session-external-event-store.ts';
import { replaySessionTerminals } from './lib/external-events/session-terminal-replay.ts';
import {
  routeSessionExternalEvent,
  type SessionEventRouteDeps,
} from './lib/external-events/session-event-routing.ts';
import type { StructuredError } from './lib/error-manager.ts';
import { deliverMessage, isTerminalTurnError } from './lib/agent/message-delivery.ts';
import {
  RESTART_RECOVERY_NOTE,
  RESTART_RECOVERY_PREFIX,
  type RestartRecoveryDeps,
  recoverRestartCutTurns,
} from './lib/agent/restart-turn-recovery.ts';
import { renderAddress } from './lib/mailbox/address.ts';
import { handoffPromptToMailbox } from './lib/mailbox/handoff.ts';
import { SESSION_EVENT_SCOPE } from './lib/external-events/session-external-event-store.ts';
import { ExternalEventExtensionConfigStore } from './lib/external-events/extension-config-store.ts';
import {
  ExternalEventExtensionManager,
  isHttpExtension,
  isRpcExtension,
} from './lib/external-events/extension-manager.ts';
import {
  GitHubEventExtension,
  GITHUB_CREDENTIAL_SERVICE,
  GITHUB_CREDENTIAL_ACCOUNT,
} from './lib/external-events/github/index.ts';
import { createNeoReadCheckoutSync } from './lib/neo/packs/coding/read-checkout-sync.ts';
import { CodingPollFactsRepository } from './lib/neo/packs/coding/poll-facts.ts';
import { pullRequestNumbersOfTopics } from './lib/github/parse-pr-url.ts';
import { readDaemonGithubToken } from './lib/github/runtime-token.ts';
import { SessionEventSubscriptionRepository } from './storage/repositories/session-event-subscription-repository.ts';
import {
  initializeProviders,
  waitForOptionalProviderRegistration,
  disableBuiltInProvidersWithoutEnabledRecord,
} from './lib/providers/factory.js';
import { releaseSessionKeyBridges } from './lib/providers/provider-key-bridge.js';
import { OpencodeProvider } from './lib/providers/opencode-provider.ts';
import { getProviderRegistry } from './lib/providers/registry.js';
import { OAuthRefreshScheduler } from './lib/credentials/oauth-refresh-scheduler.js';
import { createMcpOAuthOperations } from './lib/connections/mcp-oauth-operations.ts';
import { createGoogleConnectionRefreshLoop } from './lib/connections/refresh-loop.ts';
import { ProviderCredentialManager } from './lib/credentials/provider-credential-manager.js';
import { KeychainUnavailableError } from './lib/credentials/credential-store.js';
import { sameCredentialIdentity } from './lib/credentials/credential-identity.js';
import { stripPersistedDiscovery } from './lib/providers/discovery-refresh-pipeline.js';
import { syncAllProviders } from './lib/providers/provider-sync.js';
import { AnthropicProvider } from './lib/providers/anthropic-provider.ts';
import {
  clearProviderFailureRecords,
  subscribeProviderFailureChanges,
} from './lib/providers/provider-failure-store.js';
import {
  backfillDeepSeekProvider,
  migrateProvidersIfNeeded,
  refreshGlmDisplayName,
  usesHumanLogin,
} from './lib/credential-discovery.ts';
import { createReactiveDatabase } from './storage/reactive-database.ts';
import { LiveQueryEngine } from './storage/live-query.ts';
import { installProcessFatalLogging } from './lib/process-fatal-logger.ts';
import { dirname, join } from 'node:path';
import {
  armStallDetectionWhenStartupSettles,
  startEventLoopWatchdog,
  type EventLoopWatchdogHandle,
} from './lib/event-loop-watchdog.ts';
import { startDaemonLagDiagnostics } from './lib/event-loop-lag.ts';
import { LagEventArchive, lagEventArchiveDirectory } from './lib/lag-event-archive.ts';
import {
  describeEventLoopStallMarker,
  eventLoopStallMarkerPath,
  eventLoopStallStackPath,
  readAndClearEventLoopStallMarker,
} from './lib/event-loop-stall-marker.ts';
import { WorkflowHookRuntimeService } from './lib/workflows/hook-runtime-service.ts';
import { WorkflowHookStateRepository } from './storage/repositories/workflow-hook-state-repository.ts';
import type { SpaceManager } from '../../space/src/managers/space-manager.ts';
import { loadSpaceDaemonModule } from './lib/space-module-loader.ts';
import type { SpaceRuntimeService } from '../../space/src/runtime/space-runtime-service.ts';
import type { TaskAgentManager } from '../../space/src/runtime/task-agent-manager.ts';
import type { SpaceWorktreeManager } from './lib/workspaces/worktree-manager.ts';
import {
  cleanupJobsInBatches,
  JobQueueRepository,
  jobQueueWrites,
} from './storage/repositories/job-queue-repository.ts';
import { JobQueueProcessor, applyStaleReclaimJitter } from './storage/job-queue-processor.ts';
import { createCleanupHandler } from './lib/job-handlers/cleanup.handler.ts';
import {
  createMemoryConsolidationHandler,
  enqueueMemoryConsolidationIfMissing,
} from './lib/job-handlers/memory-consolidation.handler.ts';
import { enqueueMailboxExpireIfMissing } from './lib/job-handlers/mailbox-expire.handler.ts';
import { createSkillValidateHandler } from './lib/job-handlers/skill-validate.handler.ts';
import {
  JOB_QUEUE_CLEANUP,
  MEMORY_CONSOLIDATION,
  MESSAGE_DELIVERY,
  SKILL_VALIDATE,
  SESSION_SCHEDULE_FIRE,
} from './lib/job-queue-constants.ts';
import { createHumanSendRecovery } from './lib/agent/human-send-recovery.ts';
import { gatewayFor } from './storage/db-gateway/db-gateway.ts';
import { createMessageDeliveryHandler } from './lib/job-handlers/message-delivery.handler.ts';
import { registerMailboxJobs } from './lib/mailbox/registration.ts';
import { boundDeliveryContent } from './lib/handoffs/bound-delivery.ts';
import { resolveMailboxSession } from './lib/mailbox/session-lookup.ts';
import { MAILBOX_LANE } from './lib/mailbox/enqueue.ts';
import { notifyFailedMailboxDelivery } from './lib/mailbox/failure.ts';
import { OXAP_REOPEN_DELIVERY_FAILURE } from './lib/oxap/oxap-reopen.ts';
import { settleMessageDeliveryDeadLetter } from './lib/job-handlers/message-delivery-dead-letter.ts';
import { asMessageDeliveryPayload } from './lib/agent/message-delivery.ts';
import { deliveryMetrics } from './lib/agent/message-delivery-metrics.ts';
import { McpImportService, seedDefaultMcpEntries } from './lib/mcp/index.ts';
import { FileIndex } from './lib/file-index.ts';
import { Logger, installConsoleLogCapture, subscribeToStructuredLogs } from './lib/logger.ts';
import { createStartupPhaseTimer } from './lib/startup-phase-timer.ts';
import { StructuredLogFileSink } from './lib/structured-log-file-sink.ts';
import { SkillsManager } from './lib/skills-manager.ts';
import {
  cleanupSuspiciousProcesses,
  ProcessWatchdog,
  type ProcessSnapshot,
} from './lib/process-watchdog.ts';
import { sweepOrphanedAgentChildren } from './lib/agent/orphan-child-sweep.ts';
import { sessionUnavailable } from './lib/session-resolution/session-lookup.ts';
import { AgentChildProcessRepository } from './storage/repositories/agent-child-process-repository.ts';
import { remoteDaemons } from './lib/remote-daemons/registry.ts';
import { RemoteDaemonSecretRepository } from './storage/repositories/remote-daemon-secret-repository.ts';
import { artifactIdentityWrites } from './storage/repositories/artifact-file-identity-write.ts';
import { OxapEngine } from './lib/oxap/oxap-engine.ts';
import { bindingHasNoToolSources } from './lib/oxap/oxap-reopen.ts';
import { createOxapRuntime } from './lib/oxap/oxap-query.ts';
import { readHubOptions, type OxapSettingsDeps } from './lib/oxap/oxap-settings.ts';
import { installOxapHub, type OxapHubBinary } from './lib/oxap/oxap-install.ts';
import { getDataDir } from './lib/data-dir.ts';
import { providerRpcWrites, providerWriter } from './storage/repositories/provider-rpc-writes.ts';
import { sessionScheduleRunWrites } from './storage/repositories/session-schedule-run-write.ts';

const mailboxLog = new Logger('mailbox');

interface ReconcilePersistedDiscoveryDeps {
  credentialManager: ProviderCredentialManager;
  db: Pick<Database, 'providers'>;
}

interface ReconcilePersistedDiscoveryCtx {
  deps: ReconcilePersistedDiscoveryDeps;
  providerId: string;
  providerCredentials: ProviderCredentials;
  storedCredentials?: ProviderCredentials | null;
  storedCredentialsInaccessible?: boolean;
  providerRecord?: ProviderRecord | null;
  envCredentials?: boolean;
  strip?: boolean;
}

async function loadPersistedDiscoveryInputs(
  ctx: ReconcilePersistedDiscoveryCtx
): Promise<ReconcilePersistedDiscoveryCtx> {
  let storedCredentials: ProviderCredentials | null = null;
  try {
    storedCredentials = await ctx.deps.credentialManager.getCredentials(ctx.providerId);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const storeStatus = ctx.deps.credentialManager.getCredentialStoreStatus();
  return {
    ...ctx,
    storedCredentials,
    storedCredentialsInaccessible:
      storedCredentials === null &&
      (storeStatus.backend === 'keychain-unavailable' ||
        storeStatus.backend === 'keychain-fallback'),
    providerRecord: ctx.deps.db.providers.getProviderByProviderId(ctx.providerId),
    envCredentials: ctx.deps.credentialManager.hasEnvironmentCredentials(ctx.providerId),
  };
}

function decidePersistedDiscoveryStrip(
  ctx: ReconcilePersistedDiscoveryCtx
): ReconcilePersistedDiscoveryCtx {
  const hasPersistedDiscovery = !!ctx.providerRecord?.configJson?.includes('discoveredModels');
  const strip =
    !ctx.storedCredentialsInaccessible &&
    ((ctx.storedCredentials === null && hasPersistedDiscovery && !ctx.envCredentials) ||
      (ctx.storedCredentials != null &&
        !sameCredentialIdentity(ctx.storedCredentials, ctx.providerCredentials)));
  return { ...ctx, strip };
}

function stripPersistedDiscoveryFromProviderRow(
  ctx: ReconcilePersistedDiscoveryCtx
): ReconcilePersistedDiscoveryCtx {
  const record = ctx.deps.db.providers.getProviderByProviderId(ctx.providerId);
  if (!record) return ctx;
  const strippedConfigJson = stripPersistedDiscovery(record.configJson);
  if (strippedConfigJson === record.configJson) return ctx;
  ctx.deps.db.providers.updateProvider(record.id, { configJson: strippedConfigJson });
  return ctx;
}

const runReconcilePersistedDiscovery = (
  superpipe({
    keepsPersistedDiscovery: (ctx: ReconcilePersistedDiscoveryCtx) => ctx.strip !== true,
  })('reconcile-persisted-discovery') as PipelineAPI
)
  .input(['ctx'])
  .pipe(loadPersistedDiscoveryInputs, 'ctx', 'ctx')
  .pipe(decidePersistedDiscoveryStrip, 'ctx', 'ctx')
  .pipe('!keepsPersistedDiscovery', 'ctx')
  .pipe(stripPersistedDiscoveryFromProviderRow, 'ctx', 'ctx')
  .endAsync('ctx') as unknown as (
  ctx: ReconcilePersistedDiscoveryCtx
) => Promise<ReconcilePersistedDiscoveryCtx>;

export async function applyStoredProviderCredentials(
  providers: Provider[],
  credentialManager: ProviderCredentialManager,
  db: Pick<Database, 'providers'>,
  logError: (...args: unknown[]) => void
): Promise<void> {
  for (const provider of providers) {
    try {
      if (provider instanceof AnthropicProvider) {
        if (
          db.providers.getProviderByProviderId(provider.id)?.authType === 'oauth' ||
          (await credentialManager.hasAnthropicSettingsLogin())
        ) {
          provider.requireOwnLogin();
        }
        const version = provider.credentialVersion;
        const credentials = await credentialManager.getCredentials(provider.id);
        if (credentials && version === provider.credentialVersion && !provider.getCredentials()) {
          provider.setCredentials(credentials);
        }
        continue;
      }
      const providerCredentials = await provider.getCredentials?.();
      if (providerCredentials?.type === 'oauth' || providerCredentials?.type === 'api_key') {
        await runReconcilePersistedDiscovery({
          deps: { credentialManager, db },
          providerId: provider.id,
          providerCredentials,
        });
      }
      if (providerCredentials?.type === 'oauth') {
        await credentialManager.storeOAuthTokens(provider.id, providerCredentials);
        continue;
      }
      if (providerCredentials?.type === 'api_key') {
        await credentialManager.storeApiKey(provider.id, providerCredentials.apiKey);
        continue;
      }

      const credentials = await credentialManager.getCredentials(provider.id);
      if (credentials && provider.setCredentials) {
        await provider.setCredentials(credentials);
      }
    } catch (error) {
      if (error instanceof KeychainUnavailableError) {
        continue;
      }
      credentialManager.markProviderHealth(provider.id, 'unhealthy');
      logError(`[Daemon] Failed to load stored credentials for ${provider.id}:`, error);
    }
  }
}

export async function syncGitHubPollingCapability(
  extensionConfigStore: Pick<
    ExternalEventExtensionConfigStore,
    'getGlobalConfig' | 'setGlobalConfig'
  >,
  pollingEnabled: boolean
): Promise<void> {
  const githubGlobalConfig = await extensionConfigStore.getGlobalConfig('github');
  await extensionConfigStore.setGlobalConfig('github', {
    ...githubGlobalConfig,
    capabilities: {
      ...githubGlobalConfig.capabilities,
      polling: pollingEnabled,
    },
  });
}

let strandedStartupFileLogCapture: (() => Promise<void>) | null = null;

export async function releaseStartupFileLogCapture(): Promise<void> {
  const release = strandedStartupFileLogCapture;
  strandedStartupFileLogCapture = null;
  await release?.();
}

export interface CreateDaemonAppOptions {
  config: Config;
  verbose?: boolean;
  standalone?: boolean;
  onStructuredLogSinkReady?: (flush: () => Promise<void>) => void;
  googleConnections?: Parameters<typeof createGoogleConnectionRefreshLoop>[1];
  codexSetupSpawn?: Parameters<typeof createCodexSetupHost>[0];
}

export interface DaemonAppContext {
  oxapEngine: OxapEngine;
  oxapSettings: OxapSettingsDeps;
  server: ServerHandle;
  handlePair: (req: Request) => Promise<Response>;
  handleSetup: (req: Request) => Promise<Response>;
  handlePair2: ((req: Request, remoteAddress: string | null) => Promise<Response>) | null;
  handleJoin: (req: Request, remoteAddress: string | null) => Promise<Response | null>;
  handleRelayEnroll: (req: Request, remoteAddress: string | null) => Promise<Response | null>;
  handleAskMarkdown: (req: Request, remoteAddress: string | null) => Promise<Response | null>;
  handleMessageImage: (req: Request, remoteAddress: string | null) => Promise<Response | null>;
  handleAttachmentUpload: (req: Request, remoteAddress: string | null) => Promise<Response | null>;
  authenticateUpgrade: (
    req: Request,
    remoteAddress: string | null
  ) => Promise<UpgradeIdentity | null>;
  guardRequest: (req: Request) => Promise<Response | null>;
  db: Database;
  messageHub: MessageHub;
  sessionManager: SessionManager;
  authManager: AuthManager;
  settingsManager: SettingsManager;
  stateManager: StateProjectionService;
  transport: WebSocketServerTransport;
  internalEventBus: InternalEventBus<DaemonInternalEventMap>;
  commandBus: InternalCommandBus<DaemonCommandMap>;
  queryBus: ReturnType<typeof createInternalQueryBus<DaemonQueryMap>>;
  externalEventStore?: ExternalEventStore;
  externalEventService?: ExternalEventService;
  extensionManager: ExternalEventExtensionManager;
  reactiveDb: ReturnType<typeof createReactiveDatabase>;
  liveQueries: LiveQueryEngine;
  spaceManager?: SpaceManager;
  spaceRuntimeService?: SpaceRuntimeService;
  taskAgentManager?: TaskAgentManager;
  spaceWorktreeManager?: SpaceWorktreeManager;
  workflowHookStateRepository: WorkflowHookStateRepository;
  workflowHookRuntimeService: WorkflowHookRuntimeService;
  jobQueue: JobQueueRepository;
  jobProcessor: JobQueueProcessor;
  skillsManager: SkillsManager;
  fileIndex: FileIndex;
  flushStructuredLogs: () => Promise<void>;
  armShutdownFuse: () => void;
  cleanup: () => Promise<void>;
}

async function invalidateInFlightModelLoads(): Promise<void> {
  setProviderRepository(null);
  try {
    const { clearModelsCache } = await import('./lib/model-service.ts');
    clearModelsCache();
    clearProviderFailureRecords();
  } catch {}
}

export async function createDaemonApp(options: CreateDaemonAppOptions): Promise<DaemonAppContext> {
  const { config, verbose = true, standalone = false } = options;
  const oxapEngine = new OxapEngine();
  let startupLogCaptureCleanup: (() => void) | null = null;
  let unsubscribeProviderFailureChanges: (() => void) | null = null;
  let eventLoopWatchdog: EventLoopWatchdogHandle | null = null;
  let failedStartupCleanup: (() => Promise<void>) | null = null;
  let startupAborted = false;
  let eventLoopLagLogStopped = false;
  let stopEventLoopLagLog = (): void => {
    eventLoopLagLogStopped = true;
  };
  await releaseStartupFileLogCapture().catch(() => {});
  const structuredLogSink = config.structuredLogFilePath
    ? new StructuredLogFileSink({
        path: config.structuredLogFilePath,
        maxBytes: config.structuredLogMaxBytes,
        retainedFiles: config.structuredLogRetainedFiles,
        maxPendingBytes: config.structuredLogMaxPendingBytes,
      })
    : null;
  const lagEventArchive = config.structuredLogFilePath
    ? new LagEventArchive({ directory: lagEventArchiveDirectory(config.structuredLogFilePath) })
    : null;
  const unsubscribeFileLogs = structuredLogSink
    ? subscribeToStructuredLogs((event) => {
        structuredLogSink.capture(event);
        lagEventArchive?.capture(event);
      })
    : () => {};
  const restoreConsoleCapture = installConsoleLogCapture();
  const disposeProcessFatalLogging =
    process.env.NODE_ENV === 'test'
      ? null
      : installProcessFatalLogging({
          flush: () => structuredLogSink?.flush() ?? Promise.resolve(),
        });
  let fileLogCaptureClosed = false;
  const closeFileLogCapture = async (): Promise<void> => {
    if (fileLogCaptureClosed) return;
    fileLogCaptureClosed = true;
    unsubscribeFileLogs();
    restoreConsoleCapture();
    disposeProcessFatalLogging?.();
    await structuredLogSink?.close();
    await lagEventArchive?.close();
  };
  const startupTimer = createStartupPhaseTimer(verbose ? console.log : null);

  try {
    options.onStructuredLogSinkReady?.(() => structuredLogSink?.flush() ?? Promise.resolve());

    delete process.env.CLAUDECODE;

    if (process.env.NODE_ENV !== 'test') {
      const stallMarkerPath = eventLoopStallMarkerPath(dirname(config.dbPath));
      eventLoopWatchdog = await startEventLoopWatchdog({
        deferStallDetection: true,
        markerPath: stallMarkerPath,
        stackPath: eventLoopStallStackPath(dirname(config.dbPath)),
        onNotice: (notice) => {
          if (notice.type === 'stall-detected') {
            console.error(
              `[Daemon] Event loop unresponsive for ${notice.stalledForMs}ms; the daemon is not ` +
                `serving requests. Marker written to ${stallMarkerPath}`
            );
          } else if (notice.type === 'stall-recovered') {
            console.error(`[Daemon] Event loop recovered after ${notice.stalledForMs}ms`);
          } else {
            console.error(`[Daemon] Graceful shutdown overdue by ${notice.overdueMs}ms`);
          }
        },
      });
      const priorStall = readAndClearEventLoopStallMarker(stallMarkerPath);
      if (priorStall) {
        console.error(`[Daemon] ${describeEventLoopStallMarker(priorStall)}`);
      }
    }

    const spaceEnabled = isSpaceEnabled();
    const spaceModule = spaceEnabled ? await loadSpaceDaemonModule() : null;
    if (spaceModule) registerSchemaExtension(spaceModule.schema);
    const db = new Database(
      config.dbPath,
      config.sqlQueryObservability
        ? { queryObservability: config.sqlQueryObservability }
        : undefined
    );
    const reactiveDb = createReactiveDatabase(db);
    startupTimer.start('database + auth initialize');
    await db.initialize(reactiveDb);
    setProviderRepository(db.providers);
    if (process.env['NODE_ENV'] !== 'test') db.warmEmbedder();
    const cutOffSessionIds = db.listProcessingSessionIds();
    const interruptedTurns = await db.markRestartInterruptedTurns();
    const liveQueries = new LiveQueryEngine(db.getDatabase(), reactiveDb);
    const logEvidenceService = spaceModule?.createLogEvidenceService(db);
    const unsubscribeEarlyStructuredLogs = subscribeToStructuredLogs((event) => {
      logEvidenceService?.capture(event);
      if (event.level === 'fatal') {
        logEvidenceService?.flush();
      }
    });
    startupLogCaptureCleanup = () => {
      logEvidenceService?.flush();
      unsubscribeEarlyStructuredLogs();
    };

    const logInfo = verbose ? console.log : () => {};
    if (interruptedTurns > 0)
      logInfo(
        `[Daemon] Marked ${interruptedTurns} session turn(s) cut off by the restart as interrupted`
      );
    const logError = verbose ? console.error : () => {};

    const scratchChildrenAtStartup = new AgentChildProcessRepository(db.getDatabase()).list();
    if (process.env.NODE_ENV !== 'test') {
      try {
        await sweepOrphanedAgentChildren(
          new AgentChildProcessRepository(db.getDatabase()),
          logInfo,
          logError
        );
      } catch (err) {
        logError('[Daemon] Orphaned agent child sweep failed (non-fatal):', err);
      }
    }

    const internalEventBus = createDaemonInternalEventBus();
    const jobQueue = new JobQueueRepository(db.getDatabase());
    const workflowHookStateRepository = new WorkflowHookStateRepository(db.getDatabase());
    const workflowHookRuntimeService = new WorkflowHookRuntimeService();
    const { jobQueueMaxConcurrent, messageDeliveryMaxConcurrent } =
      getDeliveryConfig().deliveryPolicy;
    const jobProcessor = new JobQueueProcessor(jobQueue, {
      db: db.gateway,
      pollIntervalMs: 1000,
      maxConcurrent: jobQueueMaxConcurrent,
      staleThresholdMs: 5 * 60 * 1000,
    });
    const transcriptRefreshStop = new AbortController();
    const driverRefreshProcessor = new JobQueueProcessor(jobQueue, {
      db: db.gateway,
      pollIntervalMs: 1000,
      maxConcurrent: 2,
      staleThresholdMs: 5 * 60 * 1000,
    });
    const mailboxExpireProcessor = new JobQueueProcessor(jobQueue, {
      db: db.gateway,
      pollIntervalMs: 1000,
      maxConcurrent: 1,
      staleThresholdMs: 5 * 60 * 1000,
    });
    const messageDeliveryProcessor = new JobQueueProcessor(jobQueue, {
      db: db.gateway,
      pollIntervalMs: 1000,
      maxConcurrent: messageDeliveryMaxConcurrent,
      staleThresholdMs: 5 * 60 * 1000,
      settlementGraceMs: 35_000,
    });
    jobProcessor.setChangeNotifier(() => {});
    driverRefreshProcessor.setChangeNotifier(() => {});
    mailboxExpireProcessor.setChangeNotifier(() => {});
    messageDeliveryProcessor.setChangeNotifier((table, scope) => {
      reactiveDb.notifyChange(table, scope);
    });
    let sessionManager: SessionManager | null = null;
    let taskAgentManager: TaskAgentManager | null = null;
    const processWatchdog = new ProcessWatchdog(undefined, () =>
      cleanupSuspiciousProcesses({
        getRootPids: (snapshot?: ProcessSnapshot[]) => {
          const live: number[] = [];
          const exited: number[] = [];
          if (sessionManager) {
            const split = sessionManager.getTrackedAgentRootPidsSplit(snapshot);
            live.push(...split.live);
            exited.push(...split.exited);
          }
          if (taskAgentManager) {
            const split = taskAgentManager.getTrackedAgentRootPidsSplit();
            live.push(...split.live);
            exited.push(...split.exited);
          }
          return { live, exited };
        },
      })
    );

    const spaceManager = spaceModule?.createSpaceManager(db.getDatabase(), reactiveDb);

    const authManager = new AuthManager(db, config);
    await authManager.initialize();

    const settingsManager = new SettingsManager(
      db,
      process.env.HYPERNEO_WORKSPACE_PATH ?? homedir()
    );
    const getGitHubPollingIntervalSeconds = () => {
      const value = settingsManager.getGlobalSettings().githubPollingInterval;
      if (value === undefined || !Number.isFinite(value)) return 120;
      return Math.min(MAX_GITHUB_POLLING_INTERVAL_SECONDS, Math.max(0, Math.trunc(value)));
    };
    applyProviderModelAllowlistsToEnv(settingsManager.getGlobalSettings().providerModelAllowlists);
    const daemonId = await db.gateway.call(artifactIdentityWrites, 'ensure', randomUUID());
    remoteDaemons.restore(
      settingsManager.getGlobalSettings().attachedDaemons ?? [],
      (attachedDaemons) => settingsManager.updateGlobalSettings({ attachedDaemons }),
      new RemoteDaemonSecretRepository(db.getDatabase()),
      daemonId
    );

    const credentialManager = ProviderCredentialManager.create(db.getDatabase());
    startupTimer.start('provider import');
    try {
      await migrateProvidersIfNeeded(db, credentialManager);
      await backfillDeepSeekProvider(db, credentialManager);
      refreshGlmDisplayName(db);
    } catch (err) {
      logError('[Daemon] Provider migration failed (non-fatal):', err);
    }

    disableBuiltInProvidersWithoutEnabledRecord(db.providers.listProviders());

    startupTimer.start('providers (register + credentials)');
    const providerRegistry = initializeProviders();
    internalEventBus.subscribe(
      'session.deleted',
      ({ sessionId }) => releaseSessionKeyBridges(sessionId),
      { subscriberName: 'ProviderKeyBridge.sessionDeleted' }
    );
    internalEventBus.subscribe(
      'session.updated',
      ({ sessionId, session }) => {
        if (session?.status === 'archived') releaseSessionKeyBridges(sessionId);
      },
      { subscriberName: 'ProviderKeyBridge.sessionArchived' }
    );
    await waitForOptionalProviderRegistration(providerRegistry);
    await applyStoredProviderCredentials(
      providerRegistry.getAll(),
      credentialManager,
      db,
      logError
    );

    startupTimer.start('provider sync (custom endpoints / registry)');
    {
      const { syncCustomEndpointProviders } = await import('./lib/providers/factory.js');
      const { filterDisabledCustomEndpoints } = await import(
        './lib/rpc-handlers/custom-endpoint-handlers.js'
      );
      const endpoints = settingsManager.getGlobalSettings().customEndpoints ?? [];
      const syncEndpoints = filterDisabledCustomEndpoints(endpoints, db);
      await syncCustomEndpointProviders(syncEndpoints);
    }

    try {
      await syncAllProviders(() => db.providers.listEnabledProviders(), credentialManager);
    } catch (err) {
      logError('[Daemon] Provider sync failed (non-fatal):', err);
    }

    const anthropicProvider = providerRegistry.get('anthropic');
    const hasAnthropicAuth = anthropicProvider?.isAvailable() ?? false;

    if (hasAnthropicAuth) {
      void import('./lib/model-service.ts')
        .then(({ initializeModels }) => initializeModels())
        .catch((err) => {
          logError('[Daemon] Background model initialization failed (non-fatal):', err);
        });
    } /* v8 ignore next 3 */ else {
      logInfo('[Daemon] NO CREDENTIALS DETECTED - set ANTHROPIC_API_KEY or authenticate via OAuth');
      logInfo('[Daemon] Model initialization skipped - no credentials available');
    }

    startupTimer.start('message hub + MCP setup');
    const router = new MessageHubRouter({
      logger: console,
      debug: config.nodeEnv === 'development',
      maxSubscriptionsPerClient: config.maxSubscriptionsPerClient,
    });

    const messageHub = new MessageHub({
      defaultSessionId: 'global',
      debug: config.nodeEnv === 'development',
    });

    messageHub.registerRouter(router);
    const extensions = new DaemonExtensions(db.getDatabase(), messageHub);
    if (spaceModule) contributeDefaultOperations('space', spaceModule.defaultOperations);
    const logExtensionStopFailures = (failures: { id: string; error: unknown }[]) => {
      for (const { id, error } of failures)
        logError(`[Daemon] Extension ${id} failed to stop:`, error);
    };

    const transport = new WebSocketServerTransport({
      name: 'websocket-server',
      debug: config.nodeEnv === 'development',
      router,
      readInactiveDevices: (ids) => db.gateway.call(connectedDeviceReads, 'inactive', ids),
    });

    messageHub.registerTransport(transport);

    unsubscribeProviderFailureChanges = subscribeProviderFailureChanges((change) => {
      credentialManager.markProviderHealth(
        change.providerId,
        change.record === null ? 'healthy' : 'unhealthy'
      );
      internalEventBus.publishAsync('providers.changed', { sessionId: 'global' });
    });
    const googleRefresh = createGoogleConnectionRefreshLoop(
      db.getDatabase(),
      options.googleConnections
    );
    const oauthRefreshScheduler = new OAuthRefreshScheduler(credentialManager, {
      registry: providerRegistry,
      recoverDormantProvider: async (providerId) => {
        const { recoverDormantProvider } = await import('./lib/model-service.ts');
        return await recoverDormantProvider(providerId);
      },
      onProviderChanged: () => {
        internalEventBus.publishAsync('providers.changed', { sessionId: 'global' });
      },
      setNeedsLogin: (providerId, at) => db.providers.setNeedsLogin(providerId, at),
    });
    const credentialWriteListeners = new Set<(providerId: string) => void>();
    credentialManager.setCredentialWriteHooks({
      onCredentialsWritten: (providerId) => {
        oauthRefreshScheduler.resetClock(providerId);
        for (const listener of credentialWriteListeners) listener(providerId);
        for (const session of sessionManager?.getCachedSessions() ?? []) {
          if (session.providerId() !== providerId) continue;
          db.getJobQueueRepo().wakeParkedDeliveries(session.getSessionData().id, Date.now());
        }
        internalEventBus.publishAsync('providers.changed', { sessionId: 'global' });
      },
    });
    const loginRecoveryPort: Parameters<SessionManager['setLoginRecovery']>[0] = {
      refresh: (providerId) => oauthRefreshScheduler.refreshNow(providerId),
      refreshState: (providerId) => oauthRefreshScheduler.clock(providerId),
      needsLoginAt: (providerId) => db.providers.getNeedsLoginAt(providerId),
      setNeedsLogin: (providerId, at) => db.providers.setNeedsLogin(providerId, at),
      onCredentialsWritten: (callback) => {
        credentialWriteListeners.add(callback);
        return () => credentialWriteListeners.delete(callback);
      },
    };
    const unsubscribeStructuredLogs = unsubscribeEarlyStructuredLogs;

    const commandBus = createInternalCommandBus<DaemonCommandMap>();

    const queryBus = createInternalQueryBus<DaemonQueryMap>();

    seedDefaultMcpEntries(db);

    const mcpImportService = new McpImportService(db);
    startupTimer.start('mcp import sweep (.mcp.json)');
    if (process.env.NODE_ENV !== 'test') {
      try {
        const { results, orphanPruned } = await mcpImportService.refreshAll();
        const added = results.reduce((s, r) => s + r.added, 0);
        const updated = results.reduce((s, r) => s + r.updated, 0);
        const removed = results.reduce((s, r) => s + r.removed, 0) + orphanPruned;
        const skippedFiles = results.filter((r) => r.status !== 'ok').length;
        logInfo(
          `[Daemon] MCP import sweep: ${added} added, ${updated} updated, ${removed} removed` +
            (skippedFiles > 0 ? `, ${skippedFiles} file(s) skipped` : '') +
            ` across ${results.length} scanned`
        );
      } catch (err) {
        logError('[Daemon] MCP import sweep failed (non-fatal):', err);
      }
    }

    const skillsManager = new SkillsManager(db.skills, db.appMcpServers, db, jobQueue);
    await skillsManager.initializeBuiltins();

    try {
      startupTimer.start('skill plugin wrappers');
      await skillsManager.ensureBuiltinPluginWrappers();
    } catch (err) {
      logError('[Daemon] Failed to ensure builtin skill plugin wrappers (non-fatal):', err);
    }

    startupTimer.start('tool selection migration');
    migrateSessionToolSelections(db.getDatabase(), {
      skills: db.skills.findAll(),
      registry: db.appMcpServers.list(),
      overrides: db.mcpEnablement.listAll(),
    });

    const logScratchError = (error: unknown) =>
      logError('[Daemon] Scratch cleanup failed (non-fatal):', error);
    try {
      await collectDaemonScratch(true, scratchChildrenAtStartup, logScratchError);
    } catch (error) {
      logScratchError(error);
    }

    const oxapStateDirectory = join(getDataDir(), 'oap');
    const capabilityDirectory = join(oxapStateDirectory, 'session-tool-sources');
    await rm(capabilityDirectory, { recursive: true, force: true });
    await mkdir(capabilityDirectory, { recursive: true, mode: 0o700 });
    let installingOxap: Promise<OxapHubBinary> | undefined;
    const oxapSettings: OxapSettingsDeps = {
      settings: () => settingsManager.getGlobalSettings(),
      writeHub: (oxapHub) => settingsManager.updateGlobalSettings({ oxapHub }),
      records: () => db.providers.listProviders(),
      writeProvider: async (id, configJson) => {
        await providerWriter(db.providers).call(providerRpcWrites, 'updateProvider', id, {
          configJson,
        });
        await clearCacheAndNotifyProvidersChanged(internalEventBus);
      },
      key: async (providerId) => {
        const provider = providerRegistry.get(providerId);
        if (provider instanceof OpencodeProvider) return provider.getApiKey();
        const credentials = await credentialManager.getCredentials(providerId);
        return credentials?.type === 'api_key' ? credentials.apiKey : undefined;
      },
      install: (installed) => {
        installingOxap ??= installOxapHub(join(oxapStateDirectory, 'install'), installed).finally(
          () => {
            installingOxap = undefined;
          }
        );
        return installingOxap;
      },
      engine: oxapEngine,
      stateDirectory: oxapStateDirectory,
      environment: process.env,
      copilotModels: async () => [
        ...new Set([
          ...getAvailableModels()
            .filter((model) => model.provider === 'anthropic-copilot')
            .map((model) => model.id),
          ...(await db.listOxapSessionModels('oxap-copilot')),
        ]),
      ],
    };
    const mcpOAuth = createMcpOAuthOperations(db, credentialManager.getCredentialStore(), () =>
      emitChanged(internalEventBus)
    );
    startupTimer.start('session manager');
    sessionManager = new SessionManager(
      reactiveDb.db,
      messageHub,
      authManager,
      settingsManager,
      internalEventBus,
      {
        defaultModel: config.defaultModel,
        maxTokens: config.maxTokens,
        temperature: config.temperature,
        disableWorktrees: config.disableWorktrees,
        oxapCredentials: oxapSettings,
      },
      jobQueue,
      jobProcessor,
      skillsManager,
      db.appMcpServers,
      () =>
        readDaemonGithubToken(() =>
          credentialManager
            .getCredentialStore()
            .get(GITHUB_CREDENTIAL_SERVICE, GITHUB_CREDENTIAL_ACCOUNT)
        ),
      createOxapRuntime(
        oxapEngine,
        {
          installed: () => !!oxapSettings.settings().oxapHub,
          read: () => readHubOptions(oxapSettings),
        },
        internalEventBus,
        reactiveDb.db,
        messageHub,
        (providerId) => db.providers.getProviderByProviderId(providerId),
        undefined,
        async (sessionId, reopen) => {
          if (reopen && (await bindingHasNoToolSources(oxapStateDirectory, sessionId)))
            return undefined;
          return sessionManager!.attachOperationMcp(sessionId, capabilityDirectory);
        }
      ),
      mcpOAuth.sessionProxy
    );

    sessionManager.setLoginRecovery(loginRecoveryPort);
    sessionManager.start();

    startupTimer.start('state projection service');
    const stateManager = new StateProjectionService(
      messageHub,
      sessionManager,
      authManager,
      settingsManager,
      config,
      db,
      internalEventBus,
      undefined,
      credentialManager,
      reactiveDb
    );

    const clientEventGateway = stateManager.getClientEventGateway();
    const clientEventBridge = createClientEventBridge(
      internalEventBus,
      clientEventGateway,
      stateManager,
      (task) => stampActiveAttempt(db.getDatabase(), task as TaskCore)
    );
    clientEventBridge.start();

    credentialManager.registerStatusChangeCallback(() => {
      void stateManager.broadcastSystemChange();
      void applyStoredProviderCredentials(
        providerRegistry.getAll(),
        credentialManager,
        db,
        logError
      );
    });

    const collectGitHubPollPage = (
      ...args: Parameters<CodingPollFactsRepository['collectExternalEventPage']>
    ) =>
      new CodingPollFactsRepository(
        db.getDatabase(),
        getGitHubPollingIntervalSeconds() * 1000
      ).collectExternalEventPage(...args);
    startupTimer.start('github + external event setup');

    const fileIndex = new FileIndex(config.workspaceRoot);
    void fileIndex.init();

    const spaceExternalEvents = spaceModule?.createExternalEvents(
      db.getDatabase(),
      reactiveDb,
      internalEventBus
    );
    const sessionExternalEventStore = new SessionExternalEventStore(db.getDatabase());
    const sessionExternalEventService = new ExternalEventService(
      sessionExternalEventStore,
      internalEventBus,
      (event) => db.gateway.run(ingestSessionEvent, event)
    );
    const sessionEventSubscriptions = new SessionEventSubscriptionRepository(db.getDatabase());
    let attendSessionExternalEvent:
      | ((delivery: SessionEventDelivery) => Promise<boolean>)
      | undefined;
    const sessionEventRouteDeps: SessionEventRouteDeps = {
      readEvent: (eventId) => sessionExternalEventStore.getById(eventId),
      listSubscriptions: () => sessionEventSubscriptions.listAll(),
      isSessionBusy: (sessionId) =>
        (sessionManager?.getCachedSession(sessionId)?.getProcessingState().status ?? 'idle') !==
        'idle',
      deliver: async (delivery) => {
        if (await attendSessionExternalEvent?.(delivery)) return;
        const outcome = await mailSessionEvent(db.getJobQueueRepo(), delivery);
        if (outcome.kind === 'rejected') {
          const reason = `[Daemon] External event for session ${delivery.sessionId} was rejected: ${outcome.reason}`;
          logError(reason);
          throw new Error(reason);
        }
      },
      removeSubscription: (sessionId, topic) => sessionEventSubscriptions.delete(sessionId, topic),
    };
    internalEventBus.subscribe(
      'externalEvent.published',
      async (event) => {
        await routeSessionExternalEvent(sessionEventRouteDeps, event);
      },
      { subscriberName: 'session-external-events', namespaceId: SESSION_EVENT_SCOPE }
    );
    const usesOxap = (sessionId: string) => isOxapHarness(db.getSession(sessionId)?.config.harness);
    const desktopHandoffs = new Set(
      await db.gateway.call(desktopContextHandoffReads, 'listPending')
    );
    const restartRecoveryDeps: RestartRecoveryDeps = {
      isClosed: (sessionId) => sessionUnavailable(db.getSession(sessionId)?.status ?? 'ended'),
      readEvidence: async (sessionId) => {
        if (desktopHandoffs.has(sessionId) || usesOxap(sessionId)) return null;
        await db.waitForSdkMessageColumns(sessionId);
        return db.gateway.call(restartRecoveryReads, 'readRestartRecoveryEvidence', sessionId);
      },
      hasActiveDelivery: (sessionId, uuid) =>
        db.getJobQueueRepo().activeDeliveryMessageUuids(sessionId).has(uuid),
      resend: async (sessionId, uuid, enqueueDelivery) => {
        const reopenedId = await db.writeSDKMessage('markDeliveryRetryableByUuid', sessionId, uuid);
        if (!reopenedId) return false;
        void internalEventBus
          .publish('messages.statusChanged', {
            sessionId,
            messageIds: [reopenedId],
            status: 'enqueued',
          })
          .catch(() => {});
        if (enqueueDelivery) {
          const jobs = db.getJobQueueRepo();
          await deliverMessage(jobs, sessionId, uuid, {
            origin: 'recovery',
            placeOf: jobs.getLatestByPayload(MESSAGE_DELIVERY, { sessionId, messageUuid: uuid }),
          });
        }
        return true;
      },
      sendNote: async (sessionId, promptUuid) => {
        const messageUuid = `${RESTART_RECOVERY_PREFIX}${promptUuid}`;
        const outcome = await handoffPromptToMailbox({
          to: renderAddress({ kind: 'session', sessionId }),
          origin: 'recovery',
          messageUuid,
          deliveryMode: 'immediate',
          message: {
            type: 'user',
            message: { role: 'user', content: RESTART_RECOVERY_NOTE },
            parent_tool_use_id: null,
            inputKind: 'system',
            neoWakeEvent: true,
          },
          jobQueue: db.getJobQueueRepo(),
        });
        if (outcome.kind !== 'rejected') return true;
        logError(
          `[Daemon] Restart recovery note for session ${sessionId} was rejected: ${outcome.reason}`
        );
        return false;
      },
    };
    const extensionConfigStore = new ExternalEventExtensionConfigStore(db.getDatabase());
    const extensionContext = {
      publisher: spaceExternalEvents
        ? routeExternalEventPublisher(spaceExternalEvents.service, sessionExternalEventService)
        : sessionExternalEventService,
      config: extensionConfigStore,
      onSourceConfigChanged(change: {
        source: string;
        spaceId?: string;
        kind: string;
        tables?: string[];
      }) {
        logInfo('[Daemon] Extension config changed', change);
        for (const table of change.tables ?? []) {
          reactiveDb.notifyChange(table);
        }
      },
    };
    const extensionManager = new ExternalEventExtensionManager();
    const replayRecordedTerminals = (subject = '') =>
      replaySessionTerminals({
        listSubscriptions: () =>
          sessionEventSubscriptions
            .listAll()
            .filter((subscription) => subscription.topic.toLowerCase().startsWith(subject)),
        readLatestPrState: (subject) => db.gateway.run(readLatestSessionPrState, subject),
        publish: (event) => sessionExternalEventService.publish(event),
      });
    const watchInventory = new GitHubWatchInventory(db.getDatabase());
    let attendPollingConcern = async (_event: NeoAttentionEvent): Promise<unknown> => undefined;
    const githubPollingEnabled = getGitHubPollingIntervalSeconds() > 0;
    await syncGitHubPollingCapability(extensionConfigStore, githubPollingEnabled);
    extensionManager.register(
      new GitHubEventExtension(db.getDatabase(), process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN, {
        collectPollPage: collectGitHubPollPage,
        spaceEvents: spaceExternalEvents?.store,
        replaySessionTerminals: replayRecordedTerminals,
        recordSessionClosure: async (event) => {
          const result = await db.gateway.run(ingestSessionEvent, event);
          if (result.action === 'invalid') throw new Error(result.reason);
          await replayRecordedTerminals(
            event.topic.slice(0, event.topic.lastIndexOf('.') + 1).toLowerCase()
          );
        },
        syncReadCheckout: createNeoReadCheckoutSync((event) => attendPollingConcern(event)),
        getPollIntervalMs: () => getGitHubPollingIntervalSeconds() * 1000,
        credentialStore: credentialManager.getCredentialStore(),
        autoReconcileWebhooks: true,
        sessionWatchRepos: () => watchInventory.list(),
        reportPollingHealth: (repos, reached, now) =>
          reportGitHubWatchHealth(
            new CodingPrLedgerRepository(db.getDatabase()),
            repos,
            reached,
            attendPollingConcern,
            now
          ),
        subscribedPullRequests: (watched) =>
          pullRequestNumbersOfTopics(
            watched.spaceId === SESSION_EVENT_SCOPE
              ? sessionEventSubscriptions.listAll().map((subscription) => subscription.topic)
              : (spaceExternalEvents?.subscribedTopics(watched.spaceId) ?? []),
            watched.owner,
            watched.repo
          ),
      })
    );

    const githubEventExtension = extensionManager.getExtension('github') as
      | GitHubEventExtension
      | undefined;
    let lastGitHubPollingIntervalSeconds = getGitHubPollingIntervalSeconds();
    internalEventBus.subscribe(
      'settings.updated',
      async (event) => {
        if (event.namespaceId !== 'global') return;
        const nextGitHubPollingIntervalSeconds = getGitHubPollingIntervalSeconds();
        if (nextGitHubPollingIntervalSeconds === lastGitHubPollingIntervalSeconds) return;
        void (async () => {
          await syncGitHubPollingCapability(
            extensionConfigStore,
            getGitHubPollingIntervalSeconds() > 0
          );
          await githubEventExtension?.refreshPollingInterval();
        })();
        lastGitHubPollingIntervalSeconds = nextGitHubPollingIntervalSeconds;
      },
      { subscriberName: 'github-polling-settings' }
    );

    internalEventBus.subscribe(
      'providers.changed',
      () => {
        for (const agentSession of sessionManager?.getCachedSessions() ?? []) {
          agentSession.reevaluateContextBudgetAfterModelSwitch().catch((error) => {
            logError(
              `[Daemon] Context budget re-evaluation failed for session ` +
                `${agentSession.getSessionData().id}:`,
              error
            );
          });
        }
      },
      { subscriberName: 'providers-changed-context-budget' }
    );

    startupTimer.start('external event extensions');
    for (const extension of extensionManager.getAll()) {
      const globalConfig = await extensionContext.config.getGlobalConfig(extension.sourceId);
      if (!globalConfig.globallyEnabled) continue;

      if (isHttpExtension(extension)) {
        extensionManager.registerRoutes(extension.routes, extensionContext);
      }
      if (isRpcExtension(extension) && globalConfig.capabilities.rpcConfig) {
        extensionManager.registerRpcHandlers(extension.sourceId, messageHub, extensionContext);
      }

      await extensionManager.startExtension(extension.sourceId, extensionContext);
      logInfo(`[Daemon] Started external event extension: ${extension.sourceId}`);
    }

    startupTimer.start('rpc handlers + space runtime provision');
    const codexHost =
      process.platform === 'darwin' ? createCodexSetupHost(options.codexSetupSpawn) : undefined;
    const codexSetup =
      codexHost && (options.codexSetupSpawn || process.env.NODE_ENV !== 'test')
        ? createCodexSetup(
            codexHost,
            () => settingsManager.getGlobalSettings().codexAppServerBridge,
            (codexAppServerBridge) => {
              settingsManager.updateGlobalSettings({ codexAppServerBridge });
            }
          )
        : undefined;
    let setupLink: (SetupLink & { origin: string }) | null = null;
    let setupOrigin: string | null = null;
    const laterLinks = createLaterLinks();
    const rpcHandlers = await setupRPCHandlers(
      {
        admitCodexWork:
          codexHost &&
          ((send) => {
            codexSetup?.firstUse();
            return codexHost.admit(send);
          }),
        codexSetup,
        setupLinkOperation: createSetupLinkOperation(
          () => setupLink,
          () => db.gateway.call(pairingRequestReads, 'setupWindow'),
          {
            generation: () => db.gateway.call(pairingRequestReads, 'laterLinkGeneration'),
            mint: (generation) => laterLinks.mint(generation, Date.now()),
            origin: () => setupOrigin,
          }
        ),
        extensions,
        deviceOf: (clientId) => transport.deviceOf(clientId),
        watchSessionRepo: async (owner, repo) =>
          (await githubEventExtension?.watchSessionRepo(owner, repo)) ?? null,
        messageHub,
        sessionManager,
        authManager,
        credentialManager,
        settingsManager,
        config,
        internalEventBus,
        commandBus,
        db,
        externalEventExtensionManager: extensionManager,
        externalEventExtensionConfigStore: extensionConfigStore,
        externalEventExtensionContext: extensionContext,
        jobQueue,
        jobProcessor,
        restartCutSessionIds: cutOffSessionIds,
        reactiveDb,
        liveQueries,
        skillsManager,
        mcpImportService,
        mcpOAuthOperations: mcpOAuth.operations,
        oxapSettings,
        fileIndex,
      },
      spaceModule && spaceManager && spaceExternalEvents
        ? (rpcDeps, host) =>
            spaceModule.createRpc(
              {
                ...rpcDeps,
                spaceManager,
                externalEventStore: spaceExternalEvents.store,
                externalEventService: spaceExternalEvents.service,
              },
              host
            )
        : undefined
    );
    jobProcessor.register(NEO_FRONT_INFERENCE, rpcHandlers.frontInference);
    driverRefreshProcessor.register(NEO_DRIVER_REFRESH, rpcHandlers.driverRefresh);
    for (const id of desktopHandoffs)
      void sessionManager
        .getSessionAsync(id)
        .catch((error) => logError('[Daemon] Desktop context handoff recovery failed:', error));
    void recoverRestartCutTurns(cutOffSessionIds, restartRecoveryDeps)
      .then((results) => {
        const acted = results.filter((result) => result.resumed).length;
        if (acted > 0) logInfo(`[Daemon] Resumed ${acted} session turn(s) cut off by the restart`);
      })
      .catch((error) => logError('[Daemon] Restart turn recovery failed:', error));
    const cooldownResumeTimers = db.listRestartCooldownResumes().map(({ sessionId, resumeAt }) => {
      const timer = setTimeout(
        () =>
          void db
            .takeRestartCooldownResume(sessionId)
            .then((taken) =>
              taken ? recoverRestartCutTurns([sessionId], restartRecoveryDeps) : []
            )
            .catch((error) =>
              logError(`[Daemon] Cooldown resume for session ${sessionId} failed:`, error)
            ),
        Math.max(0, resumeAt - Date.now())
      );
      timer.unref?.();
      return timer;
    });
    const { cleanup: rpcHandlerCleanup, space } = rpcHandlers;
    attendPollingConcern = rpcHandlers.attendPollingConcern;
    attendSessionExternalEvent = rpcHandlers.attendSessionExternalEvent;
    taskAgentManager = space?.taskAgentManager ?? null;

    startupTimer.start('space runtime ready kickoff + HTTP/WS server bind');
    const spaceRuntimeReadyPromise = space?.spaceRuntimeService.ready() ?? Promise.resolve();
    if (spaceModule && space && spaceManager)
      extensions.register(
        spaceModule.createDaemonExtension({
          db,
          reactiveDb,
          jobQueue,
          jobProcessor,
          internalEventBus,
          spaceManager,
          spaceWorktreeManager: space.spaceWorktreeManager,
          spaceAgentInactivityWatchdog: space.spaceAgentInactivityWatchdog,
          spaceRuntimeService: space.spaceRuntimeService,
          spaceRuntimeReadyPromise,
          spaceGoalService: space.spaceGoalService,
          goalAutomationService: space.goalAutomationService,
          cancelInactivityWatchdog: space.cancelInactivityWatchdog,
          logInfo,
          logError,
          sessionManager,
          taskAgentManager: space.taskAgentManager,
        })
      );

    const wsHandlers = createWebSocketHandlers(transport, sessionManager);
    const pairing = new DevicePairingRepository(db.getDatabase());
    const handlePeerPair = createPeerPairRoute(db.gateway);
    const handlePair = createPairRoute({
      daemonId,
      repo: pairing,
      limiter: daemonPairingLimiter,
      now: Date.now,
      waits: daemonPairWaits,
    });
    const handleSetup = createSetupRoute({
      db: db.gateway,
      limiter: daemonPairingLimiter,
      now: Date.now,
      link: () => setupLink,
      later: laterLinks,
    });
    const authenticateUpgrade = createUpgradeAuthenticator({
      db: () => db.gateway,
      now: Date.now,
    });
    const relayEnrollment = relayEnrollmentFor(db);
    const issueRelayInvitation = relayEnrollment?.issue;
    const enrollRelayDevice = createRelayDeviceEnrollmentHandler(
      authenticateUpgrade,
      issueRelayInvitation
    );
    const handleRelayEnroll = async (req: Request, remoteAddress: string | null) =>
      new URL(req.url).pathname === '/relay/enroll' && req.method === 'POST'
        ? enrollRelayDevice({
            request: req,
            peer: remoteAddress,
            allowedHosts: settingsManager.getGlobalSettings().allowedHosts ?? [],
          })
        : null;
    const handlePair2 = readConfigFamily('flags').pairingV2
      ? createPair2Route({
          db: db.gateway,
          limiter: daemonPairingLimiter,
          now: Date.now,
          authenticate: (req, remoteAddress) => authenticateUpgrade(req, remoteAddress),
          relayInvitation: (req, peer) =>
            issueRelayInvitation &&
            (req.headers.get('x-forwarded-proto') === 'https' ||
              new URL(req.url).searchParams.get('relayOnly') === '1') &&
            judgeJoinTransport(
              req,
              peer,
              server?.port ?? config.port,
              settingsManager.getGlobalSettings().allowedHosts ?? []
            )
              ? issueRelayInvitation
              : undefined,
        })
      : null;
    const handleJoin = createJoinRoute({
      db: db.gateway,
      now: Date.now,
      port: () => server?.port ?? config.port,
      httpsHosts: () => settingsManager.getGlobalSettings().allowedHosts ?? [],
      authenticate: (req, remoteAddress) => authenticateUpgrade(req, remoteAddress),
    });
    const handleAskMarkdown = createAskMarkdownHandler(
      () => sessionManager.getOperationRegistry(),
      createUpgradeAuthenticator({ db: () => db.gateway, now: Date.now, agentRead: true })
    );
    const handleMessageImage = createMessageImageHandler(authenticateUpgrade, () => db.gateway);
    if (process.env.NODE_ENV !== 'test' || process.env.HYPERNEO_DATA_DIR)
      await ensureLocalCredential(db.gateway);
    const guardOrigin = createRequestGuard({
      db: () => db.gateway,
      allowedHosts: () => settingsManager.getGlobalSettings().allowedHosts ?? [],
      exempt: (req) =>
        extensionManager
          .getRegisteredRoutes()
          .some((route) => route.path === new URL(req.url).pathname),
      now: Date.now,
    });
    const guardAgent = createAgentReadGuard(() => db.gateway);
    const guardRequest = async (req: Request) => guardOrigin(req) ?? (await guardAgent(req));
    const attachments = createAttachmentUpload(
      stagedAttachmentDirectory(config.dbPath),
      authenticateUpgrade
    );
    const stopAttachmentSweep = await attachments.startSweep((error) =>
      logError('[Daemon] Could not sweep staged attachments:', error)
    );
    const stopPairingExpiry = await startPairingExpiry(db.gateway);

    let server: ServerHandle | undefined;
    let removeRuntimeDescriptorFile = () => {};
    let sessionDoor: Awaited<ReturnType<typeof startSessionDoor>> | null = null;
    failedStartupCleanup = async () => {
      startupAborted = true;
      const extensionsStopped = extensions.stop();
      await releaseFailedStartup([
        stopAttachmentSweep,
        stopPairingExpiry,
        () => relayEnrollment?.stop(),
        () => server?.stop(true),
        () => removeRuntimeDescriptorFile(),
        () => sessionDoor?.close(),
        () => codexSetup?.close() ?? codexHost?.close(),
        () => {
          for (const timer of cooldownResumeTimers) clearTimeout(timer);
        },
        () => extensionsStopped.then(logExtensionStopFailures),
        () => db.stopSdkMessageColumnsBackfill(),
        () => clientEventBridge.stop(),
        () => processWatchdog.stop(),
        () => jobProcessor.stopPolling(),
        () => transcriptRefreshStop.abort(),
        () => driverRefreshProcessor.stopPolling(),
        () => mailboxExpireProcessor.stopPolling(),
        () => messageDeliveryProcessor.stopPolling(),
        () => unsubscribeProviderFailureChanges?.(),
        () => oauthRefreshScheduler.stop(),
        () => googleRefresh.stop(),
        () => jobProcessor.stop(),
        () => driverRefreshProcessor.stop(),
        () => mailboxExpireProcessor.stop(),
        () => taskAgentManager?.cleanupAll(),
        () => sessionManager?.cleanup(),
        () => messageDeliveryProcessor.stop(),
        () => messageHub.cleanup(),
        () => rpcHandlerCleanup(),
        () => space?.spaceRuntimeService.stop(),
        () => liveQueries.dispose(),
        ...extensionManager
          .getAll()
          .map((extension) => () => extensionManager.stopExtension(extension.sourceId)),
        () =>
          Promise.allSettled(providerRegistry.getAll().map((provider) => provider.shutdown?.())),
        () => fileIndex.dispose(),
        () => {
          const release = startupLogCaptureCleanup;
          startupLogCaptureCleanup = null;
          release?.();
        },
      ]);
      await releaseFailedStartup([() => stopProjectMirror(db.getDbPath()), () => db.close()]);
    };
    relayEnrollment?.start({
      handlers: wsHandlers,
      http: createRelayHttp(handlePair, handlePair2, handleMessageImage, attachments.handle),
      async authenticate(credential, pin) {
        if (!pin.deviceId) return { reason: 'refused' };
        const req = new Request('http://relay/ws', {
          headers: { host: 'relay', authorization: `Bearer ${credential}` },
        });
        const device = await authenticateUpgrade(req, null, true, {
          deviceId: pin.deviceId,
          credentialId: Buffer.from(pin.credential).toString('hex'),
        });
        return device
          ? { value: { connectionSessionId: 'global', device } }
          : { reason: 'refused' };
      },
    });
    const codexBridge = settingsManager.getGlobalSettings().codexAppServerBridge;
    if (codexHost && codexBridge?.enabled === true) {
      await (codexSetup?.login() ?? codexHost.startBridge(codexBridge.port)).catch(
        (error: Error) => {
          logError(`[Daemon] Codex bridge unavailable: ${error.message}`);
        }
      );
    }
    server = await createHttpWsServer({
      hostname: config.host,
      port: config.port,

      async fetch(req, upgrade, client) {
        const url = new URL(req.url);
        const refused = await guardRequest(req);
        if (refused) return refused;

        if (req.method === 'OPTIONS') {
          return new Response(null, {
            headers: {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
              'Access-Control-Allow-Headers': 'Content-Type',
            },
          });
        }

        const markdown = await handleAskMarkdown(req, client?.remoteAddress ?? null);
        if (markdown) return markdown;
        const image = await handleMessageImage(req, client?.remoteAddress ?? null);
        if (image) return image;
        const attachment = await attachments.handle(req, client?.remoteAddress ?? null);
        if (attachment) return attachment;

        if (url.pathname === '/ws') {
          const device = await authenticateUpgrade(req, client?.remoteAddress ?? null);
          if (!device)
            return new Response('Device pairing required', {
              status: 401,
              headers: { 'Cache-Control': 'no-store' },
            });
          if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket')
            return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
          const upgradeResponse = upgrade(req, {
            connectionSessionId: 'global',
            device,
          });

          if (upgradeResponse) {
            return upgradeResponse;
          }

          return new Response('WebSocket upgrade failed', { status: 500 });
        }

        if (standalone && url.pathname === '/') {
          return Response.json(
            {
              name: 'HyperNeo Daemon',
              version: BUILD_METADATA.version,
              status: 'running',
              dataMigration: db.getDataMigrationStatus(),
              protocol: 'WebSocket-only (MessageHub RPC + Pub/Sub)',
              endpoints: {
                webSocket: '/ws',
              },
              note: 'All operations use MessageHub protocol with bidirectional RPC and Pub/Sub. Session routing via message.sessionId field. REST API has been removed.',
            },
            {
              headers: { 'Access-Control-Allow-Origin': '*' },
            }
          );
        }

        if (url.pathname === '/pair' && req.method === 'POST') return handlePair(req);
        if (url.pathname === '/setup' && (req.method === 'POST' || req.method === 'HEAD'))
          return handleSetup(req);
        const joined = await handleJoin(req, client?.remoteAddress ?? null);
        if (joined) return joined;
        const enrolled = await handleRelayEnroll(req, client?.remoteAddress ?? null);
        if (enrolled) return enrolled;
        if (handlePair2 && url.pathname.startsWith('/pair2/'))
          return handlePair2(req, client?.remoteAddress ?? null);
        if (url.pathname === '/neo-peer/message' && req.method === 'POST')
          return rpcHandlers.handlePeerMessage(req);
        if (url.pathname === '/neo-peer/pair' && req.method === 'POST') return handlePeerPair(req);

        const extensionRoute = extensionManager
          .getRegisteredRoutes()
          .find((route) => route.path === url.pathname && route.method === req.method);
        if (extensionRoute) {
          return extensionRoute.handle(req);
        }

        if (url.pathname === '/hello' && req.method === 'GET') {
          return new Response('Hello World', {
            status: 200,
            headers: { 'Access-Control-Allow-Origin': '*' },
          });
        }

        return new Response('Not found', {
          status: 404,
          headers: { 'Access-Control-Allow-Origin': '*' },
        });
      },

      websocket: wsHandlers,

      onError(error) {
        logError('Server error:', error);
        return new Response(
          JSON.stringify({
            error: 'Internal server error',
            message: error instanceof Error ? error.message : String(error),
          }),
          {
            status: 500,
            headers: {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
            },
          }
        );
      },
    });

    removeRuntimeDescriptorFile =
      process.env.NODE_ENV === 'test' ? () => {} : writeRuntimeDescriptor(config.host, server.port);
    if (process.env.NODE_ENV !== 'test' || process.env.HYPERNEO_DATA_DIR) {
      setupOrigin = new URL(runtimeUrl(config.host, server.port)).origin;
      await ensureLocalCredential(db.gateway, 'agent', setupOrigin);
      const link = await mintSetupToken(db.gateway);
      if (link) setupLink = { ...link, origin: setupOrigin };
    }

    startupTimer.start('post-bind jobs + background services');
    void db.startSdkMessageColumnsBackfill(() => {
      void stateManager.broadcastSystemChange();
    });
    const openMessageSearchMergeGate = (): void => {
      if (startupAborted) return;
      db.startMessageSearchMerges();
      void db.startSdkMessageColumnsBackfill().then((complete) => {
        if (complete) db.startSdkMessageBodyCopy();
      });
    };
    void spaceRuntimeReadyPromise.then(openMessageSearchMergeGate, openMessageSearchMergeGate);
    if (space)
      void spaceRuntimeReadyPromise.then(() => {
        logInfo('[Daemon] Space runtime startup provisioning complete');
      });
    jobProcessor.register(
      SKILL_VALIDATE,
      createSkillValidateHandler(skillsManager, db.appMcpServers)
    );
    jobProcessor.register(
      JOB_QUEUE_CLEANUP,
      createCleanupHandler(jobQueue, (params) => cleanupJobsInBatches(db.gateway, params))
    );
    if (spaceEnabled)
      jobProcessor.register(
        MEMORY_CONSOLIDATION,
        createMemoryConsolidationHandler(db.agentMemory, jobQueue)
      );
    registerMailboxJobs({
      jobQueue,
      attendSessionAttention: rpcHandlers.attendSessionAttention,
      jobProcessor,
      mailboxExpireProcessor,
      db,
      internalEventBus,
      sessionManager,
      isSessionHeldByTaskLimit: (sessionId) =>
        taskAgentManager?.isSessionHeldByTaskRateLimit(sessionId) ?? false,
      getSession: (sessionId) => resolveMailboxSession(sessionId, sessionManager, taskAgentManager),
      captureAdmission: spaceModule
        ? (entry) => spaceModule.captureMailboxAdmission(db.getDatabase(), entry)
        : undefined,
      isSessionArchived: (sessionId: string) =>
        reactiveDb?.db.getSession(sessionId)?.status === 'archived',
      logError: (message) => mailboxLog.error(message),
    });

    const humanSend = createHumanSendRecovery({
      getSession: async (sessionId) => (await sessionManager?.getSessionAsync(sessionId)) ?? null,
      refreshCredentials: (providerId) => oauthRefreshScheduler.refreshNow(providerId),
      wakeParked: async (sessionId) => {
        await gatewayFor(db.getDatabase()).call(
          jobQueueWrites,
          'wakeParkedDeliveries',
          sessionId,
          Date.now()
        );
      },
      reopen: (sessionId, uuid) =>
        restartRecoveryDeps.resend(
          sessionId,
          uuid,
          !restartRecoveryDeps.hasActiveDelivery(sessionId, uuid)
        ),
    });

    const { prepare: prepareSdkHumanSend } = humanSend;
    messageDeliveryProcessor.register(
      MESSAGE_DELIVERY,
      createMessageDeliveryHandler({
        jobQueue,
        prepareHumanSend: async (sessionId) =>
          usesOxap(sessionId) ? 'deliver' : prepareSdkHumanSend(sessionId),
        watchHumanSend: (sessionId, uuid) => {
          if (!usesOxap(sessionId)) humanSend.watch(sessionId, uuid);
        },
        getSession: async (sessionId: string) => {
          const indexed = taskAgentManager?.getSubSession(sessionId);
          if (indexed && sessionManager?.getCachedSession(sessionId) === indexed) {
            return indexed;
          }
          const session = (await sessionManager?.getSessionAsync(sessionId)) ?? null;
          if (
            session &&
            isWorkflowSubSessionIdentity(sessionId) &&
            !hasRuntimeWorkerOperations(session.getSessionData().config)
          ) {
            return null;
          }
          return session;
        },
        getSessionCooldownRetryAt: (sessionId: string) =>
          taskAgentManager?.getRestoredRateLimitRetryAt(sessionId) ?? null,
        getMessageContent: (sessionId: string, messageUuid: string) =>
          reactiveDb?.db.getSDKMessageRepo().getDeliveryContent(sessionId, messageUuid) ?? null,
        prepareContent: async (loaded, job) =>
          rpcHandlers.prepareNeoInput(
            job.payload.sessionId as string,
            await boundDeliveryContent(db.getDatabase(), job, loaded)
          ),
        isSessionArchived: (sessionId: string) =>
          reactiveDb?.db.getSession(sessionId)?.status === 'archived',
        markDeliveryFailed: async (sessionId: string, messageUuid: string) =>
          (await reactiveDb?.db.writeSDKMessage(
            'markDeliveryFailedByUuid',
            sessionId,
            messageUuid
          )) ?? null,
        publishStatusChanged: (sessionId: string, messageIds: string[]) =>
          internalEventBus.publish('messages.statusChanged', {
            sessionId,
            messageIds,
            status: 'failed',
          }),
      }),
      {
        dequeueMode: {
          kind: 'session-fifo',
          releasedPath: '$.released',
          waitsBehind: [{ queue: MAILBOX_LANE, sessionIdPath: '$.to.sessionId' }],
        },
        onDead: (job) => {
          deliveryMetrics.recordDeadLetter();
          const payload = asMessageDeliveryPayload(job.payload);
          if (!payload) return;
          if (job.error?.startsWith(OXAP_REOPEN_DELIVERY_FAILURE)) {
            void notifyFailedMailboxDelivery(jobQueue, payload, job.error).catch((error) =>
              logError('[Daemon] Could not report a failed worker input:', error)
            );
          }
          const store = reactiveDb?.db;
          if (!store) return;
          const session =
            taskAgentManager?.getSubSession(payload.sessionId) ??
            sessionManager?.getSession(payload.sessionId);
          void settleMessageDeliveryDeadLetter(
            payload,
            {
              markDeliveryFailedByUuid: (sid, uuid) =>
                store.writeSDKMessage('markDeliveryFailedByUuidInclusive', sid, uuid),
              publishStatusChanged: (sid, messageIds) =>
                internalEventBus.publish('messages.statusChanged', {
                  sessionId: sid,
                  messageIds,
                  status: 'failed',
                }),
              publishSessionError: (sid, error) =>
                internalEventBus.publish('session.error', { sessionId: sid, error }),
              settleSkippedDelivery: (uuid) =>
                session?.settleSkippedDelivery(uuid) ?? Promise.resolve(),
              resetStuckProcessingState: (sid, uuid) =>
                session?.clearStuckProcessingState(uuid) ?? Promise.resolve(),
            },
            job.error
          ).catch(() => {});
        },
      }
    );

    const reportTask = async (sessionId: string, failed: boolean) => {
      if (!sessionId.startsWith('scheduled:')) return;
      const conversationId = await gatewayFor(rpcHandlers.sessionScheduler.db).call(
        sessionScheduleRunWrites,
        'reportTask',
        sessionId,
        failed
      );
      if (conversationId) messageHub.event('neo.publications.changed', { conversationId });
    };
    internalEventBus.subscribe(
      'session.updated',
      ({ sessionId, processingState }) => {
        if (processingState?.status === 'idle' || processingState?.status === 'interrupted')
          return reportTask(sessionId, processingState.status === 'interrupted');
      },
      { subscriberName: 'scheduledTask.result' }
    );
    internalEventBus.subscribe(
      'messages.statusChanged',
      ({ sessionId, status }) => {
        if (sessionId && status === 'failed') return reportTask(sessionId, true);
      },
      { subscriberName: 'scheduledTask.deliveryFailure' }
    );
    internalEventBus.subscribe(
      'session.errorObserved',
      ({ sessionId, details }) => {
        const error = details as StructuredError | undefined;
        if (
          error &&
          (isTerminalTurnError(error) ||
            (error.category === 'message' && error.metadata?.messageId))
        )
          return reportTask(sessionId, true);
      },
      { subscriberName: 'scheduledTask.executionFailure' }
    );
    const unfinished = await gatewayFor(rpcHandlers.sessionScheduler.db).call(
      sessionScheduleRunWrites,
      'unsettledTasks'
    );
    for (const id of unfinished) await reportTask(id, false);
    jobProcessor.register(
      SESSION_SCHEDULE_FIRE,
      createSessionScheduleFire({
        scheduler: rpcHandlers.sessionScheduler,
        openTask: async (sessionId, title, ownerSessionId) => {
          if (db.getSession(sessionId)) return;
          const workspacePath =
            db.getSession(ownerSessionId)?.workspacePath?.trim() || config.workspaceRoot?.trim();
          if (!workspacePath || !(await stat(workspacePath)).isDirectory())
            throw new Error('Scheduled task workspace is unavailable');
          await sessionManager.createSession({
            sessionId,
            title,
            workspacePath,
            worktreeMode: 'direct',
          });
        },
        notified: (conversationId) => {
          messageHub.event('neo.publications.changed', { conversationId });
        },
        ...createScheduleDelivery(
          db,
          () => sessionManager.getOperationRegistry(),
          rpcHandlers.attendSessionAttention
        ),
      })
    );

    googleRefresh.start();
    if (usesHumanLogin()) {
      oauthRefreshScheduler.start();
      logInfo('[Daemon] OAuth refresh scheduler started');
    } else {
      logInfo('[Daemon] OAuth refresh scheduler skipped: test daemon without the human login');
    }

    if (await scheduleUniqueJob(jobQueue, JOB_QUEUE_CLEANUP, Date.now())) {
      logInfo('[Daemon] Enqueued initial job_queue.cleanup job');
    }
    if (spaceEnabled) {
      await enqueueMemoryConsolidationIfMissing(jobQueue, Date.now());
      logInfo('[Daemon] Ensured initial memory_consolidation job');
    }
    await enqueueMailboxExpireIfMissing(jobQueue, Date.now());
    logInfo('[Daemon] Ensured initial mailbox.expire job');
    jobProcessor.register(
      WORK_TRANSCRIPT_REFRESH,
      createTranscriptRefreshHandler(
        jobQueue,
        () => settingsManager.getGlobalSettings().workFeedScope === 'own',
        transcriptRefreshStop.signal
      )
    );
    if (process.env.NODE_ENV !== 'test' || process.env.HYPERNEO_TEST_USAGE_INGEST === '1')
      await scheduleTranscriptRefresh(jobQueue, true);
    await extensions.start();
    jobProcessor.start();
    logInfo('[Daemon] Job queue processor started');
    driverRefreshProcessor.start();
    logInfo('[Daemon] Driver refresh job processor started');
    mailboxExpireProcessor.start();
    logInfo('[Daemon] Mailbox expiration job processor started');
    messageDeliveryProcessor.start();
    logInfo('[Daemon] Message-delivery job processor started');
    const sessionDoorDesktopCache: ClaudeRecordCache = new Map();
    sessionDoor =
      process.env.NODE_ENV === 'test' && !process.env.HYPERNEO_DATA_DIR
        ? null
        : await startSessionDoor(
            () => sessionManager.getOperationRegistry(),
            authenticateUpgrade,
            undefined,
            () => readClaudeDesktopRecords(CLAUDE_DESKTOP_SESSIONS, sessionDoorDesktopCache)
          ).catch((error: unknown) => {
            logError('[Daemon] Session door not started:', error);
            return null;
          });
    if (setupLink && sessionDoor) logInfo('Run hyperneo open to finish setup.');
    if (process.env.NODE_ENV !== 'test') {
      processWatchdog.start();
      logInfo('[Daemon] Process watchdog started');
    }
    if (codexSetup && (existsSync(codexStatePath(homedir())) || codexBridge?.decision))
      codexSetup.check();

    let isCleanedUp = false;
    const cleanup = async () => {
      if (isCleanedUp) {
        return;
      }
      isCleanedUp = true;
      relayEnrollment?.stop();
      await stopPairingExpiry();
      await rpcHandlers.drainTodoStarts();
      await stopAttachmentSweep();
      db.stopSdkMessageColumnsBackfill();
      startupLogCaptureCleanup = null;
      for (const timer of cooldownResumeTimers) clearTimeout(timer);

      removeRuntimeDescriptorFile();
      await (codexSetup?.close() ?? codexHost?.close());
      await sessionDoor?.close();

      logExtensionStopFailures(await extensions.stop());

      try {
        clientEventBridge.stop();

        try {
          server.stop();
        } catch {}

        const pendingCallsCount = messageHub.getPendingCallCount();
        if (pendingCallsCount > 0) {
          let checkInterval: ReturnType<typeof setInterval> | null = null;
          let resolved = false;
          await Promise.race([
            new Promise((resolve) => {
              checkInterval = setInterval(() => {
                const remaining = messageHub.getPendingCallCount();
                if (remaining === 0) {
                  clearInterval(checkInterval!);
                  checkInterval = null;
                  resolved = true;
                  logInfo('[Daemon] All pending calls completed');
                  resolve(null);
                }
              }, 100);
            }),
            new Promise((resolve) =>
              setTimeout(() => {
                if (!resolved) {
                  const remaining = messageHub.getPendingCallCount();
                  logInfo(`[Daemon] Timeout: ${remaining} calls still pending after 3s`);
                }
                resolve(null);
              }, 3000)
            ),
          ]);
          if (checkInterval) {
            clearInterval(checkInterval);
          }
        }

        processWatchdog.stop();
        logInfo('[Daemon] Process watchdog stopped');
        humanSend.stop();
        await oauthRefreshScheduler.stop();
        await googleRefresh.stop();
        logInfo('[Daemon] OAuth refresh scheduler stopped');
        messageDeliveryProcessor.stopPolling();
        logInfo('[Daemon] Message-delivery job polling stopped');
        mailboxExpireProcessor.stopPolling();
        logInfo('[Daemon] Mailbox expiration job polling stopped');
        jobProcessor.stopPolling();
        transcriptRefreshStop.abort();
        logInfo('[Daemon] Job queue polling stopped');
        driverRefreshProcessor.stopPolling();
        logInfo('[Daemon] Driver refresh job polling stopped');
        try {
          const requeued = jobQueue.requeueAllProcessing(MESSAGE_DELIVERY, Date.now());
          if (requeued.length > 0) {
            logInfo(
              `[Daemon] Requeued ${requeued.length} in-flight message_delivery job(s) for restart`
            );
            applyStaleReclaimJitter(jobQueue, requeued, Math.random, (jobId, error) => {
              logError(`[Daemon] stale-reclaim jitter reschedule failed for job ${jobId}`, error);
            });
          }
        } catch {}
        await jobProcessor.stop();
        logInfo('[Daemon] Job queue processor stopped');
        await driverRefreshProcessor.stop();
        logInfo('[Daemon] Driver refresh job processor stopped');
        await mailboxExpireProcessor.stop();
        logInfo('[Daemon] Mailbox expiration job processor stopped');
        await taskAgentManager?.cleanupAll();
        const scratchChildrenAtExit = [
          ...scratchChildrenAtStartup,
          ...new AgentChildProcessRepository(db.getDatabase()).list(),
          ...sessionManager
            .getTrackedAgentRootPidsSplit()
            .live.map((pid) => ({ pid, daemonPid: process.pid })),
        ];
        await sessionManager.cleanup();
        await oxapEngine.close();
        try {
          await collectDaemonScratch(false, scratchChildrenAtExit, logScratchError);
        } catch (error) {
          logScratchError(error);
        }
        logInfo('[Daemon] Active agent sessions stopped');

        await messageDeliveryProcessor.stop();
        logInfo('[Daemon] Message-delivery job processor stopped');

        messageHub.cleanup();

        await rpcHandlerCleanup();

        liveQueries.dispose();

        for (const extension of extensionManager.getAll()) {
          await extensionManager.stopExtension(extension.sourceId);
        }
        logInfo('[Daemon] External event extensions stopped');

        const providerRegistry = getProviderRegistry();
        await Promise.allSettled(
          providerRegistry.getAll().flatMap((p) => (p.shutdown ? [p.shutdown()] : []))
        );

        fileIndex.dispose();

        stopEventLoopLagLog();
        logEvidenceService?.flush();
        unsubscribeStructuredLogs();
        unsubscribeProviderFailureChanges?.();
        await invalidateInFlightModelLoads();

        stopProjectMirror(db.getDbPath());
        await db.close();

        logInfo('[Daemon] Graceful shutdown complete');
      } catch (error) {
        logError('Error during cleanup:', error);
        stopEventLoopLagLog();
        logEvidenceService?.flush();
        unsubscribeStructuredLogs();
        unsubscribeProviderFailureChanges?.();
        await invalidateInFlightModelLoads();
        throw error;
      } finally {
        try {
          try {
            await oxapEngine.close();
          } finally {
            await closeFileLogCapture();
          }
        } finally {
          stopEventLoopLagLog();
          eventLoopWatchdog?.stop();
        }
      }
    };

    startupTimer.finish();
    armStallDetectionWhenStartupSettles(eventLoopWatchdog, spaceRuntimeReadyPromise, {
      onArm: (reason) => {
        logInfo(`[Daemon] Event-loop stall detection armed (${reason})`);
        if (eventLoopLagLogStopped) return;
        const stop = startDaemonLagDiagnostics(messageHub, (line) => console.error(line));
        stopEventLoopLagLog = () => {
          eventLoopLagLogStopped = true;
          stop();
        };
      },
    });

    return {
      oxapEngine,
      oxapSettings,
      server,
      handlePair,
      handleSetup,
      handlePair2,
      handleJoin,
      handleRelayEnroll,
      handleAskMarkdown,
      handleMessageImage,
      handleAttachmentUpload: attachments.handle,
      authenticateUpgrade,
      guardRequest,
      db,
      messageHub,
      sessionManager,
      authManager,
      settingsManager,
      stateManager,
      transport,
      internalEventBus,
      commandBus,
      queryBus,
      externalEventStore: spaceExternalEvents?.store,
      externalEventService: spaceExternalEvents?.service,
      extensionManager,
      reactiveDb,
      liveQueries,
      spaceManager,
      spaceRuntimeService: space?.spaceRuntimeService,
      taskAgentManager: space?.taskAgentManager,
      spaceWorktreeManager: space?.spaceWorktreeManager,
      workflowHookStateRepository,
      workflowHookRuntimeService,
      jobQueue,
      jobProcessor,
      skillsManager,
      fileIndex,
      flushStructuredLogs: () => structuredLogSink?.flush() ?? Promise.resolve(),
      armShutdownFuse: () => eventLoopWatchdog?.armShutdownFuse(),
      cleanup,
    };
  } catch (error) {
    startupTimer.finish();
    await failedStartupCleanup?.();
    await oxapEngine.close();
    stopEventLoopLagLog();
    eventLoopWatchdog?.stop();
    startupLogCaptureCleanup?.();
    unsubscribeProviderFailureChanges?.();
    await invalidateInFlightModelLoads();
    restoreConsoleCapture();
    strandedStartupFileLogCapture = closeFileLogCapture;
    throw error;
  }
}
