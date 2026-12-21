import type { NeoAttentionEvent } from '../neo/attention/decide.ts';
import {
  neoExternalEventAttention,
  type SessionEventDelivery,
} from '../external-events/session-event-delivery.ts';
import { createNeoFrontHandler } from '../neo/front-job.ts';
import { createStagedImages, stagedAttachmentDirectory } from './attachment-upload-route.ts';
import { readCodingTodoWorker } from '../neo/packs/coding/worker-read.ts';
import { codingProjectIdentity } from '../neo/packs/coding/project-cleanup.ts';
import { createPeerMessageRoute } from '../../routes/neo-peer-message.ts';
import { createSessionToolActivationOperation } from '../tools/session-tool-activation.ts';
import {
  createSessionToolPreferenceWriter,
  type SessionToolPreferenceWriter,
} from '../tools/write-session-tool-preferences.ts';
import { createNeoHomeOperations } from '../neo/home/operations.ts';
import { createNeoHomeGithubOperation } from '../neo/packs/coding/home/github.ts';
import { NeoHomeRepository } from '../neo/packs/coding/home/repository.ts';
import { moveNeoFolder, neoFolderPath } from '../neo/folder.ts';
import { NEO_HOME_CONFLICT } from '../neo/home/conflict-binding.ts';
import { neoRootFolderRead } from '../../storage/repositories/neo-root-folder-worker.ts';
import { homedir } from 'node:os';
import { SessionScheduler } from '../scheduler/session-schedules.ts';
import type { AttendSessionAttention } from '../neo/attention/tell.ts';
import {
  createMemoryReviewDoneOperation,
  ensureMemoryReview,
  memoryReviewSource,
} from '../neo/memory-review-source.ts';
import { NeoMemoryRepository } from '../../storage/repositories/neo-memory-repository.ts';
import { createContextHandoffOperation } from '../desktop/context-handoff.ts';
import { createSessionScheduleOperations } from '../scheduler/operations.ts';
import { claudeInboxName } from '../drivers/claude-inbox.ts';
import { createClaudeInboxDriver } from '../drivers/claude-inbox-driver.ts';
import { ClaudeInboxRouteRepository } from '../../storage/repositories/claude-inbox-route-repository.ts';
import { createClaudeDesktopModsDriver } from '../drivers/claude-desktop-mods-driver.ts';
import { createCodexSetupOperation } from '../drivers/codex-setup-operation.ts';
import { codexSetupQuestion } from '../drivers/codex-setup-question.ts';
import type { createCodexSetup } from '../drivers/codex-setup.ts';
import { sharedLiveSessions } from '../drivers/claude-desktop-adapter.ts';
import { spawnProcess } from '../runtime-spawn/index.ts';
import { handoffPromptToMailbox } from '../mailbox/handoff.ts';
import { createRemoteSendForwarder } from '../remote-daemons/forward-send.ts';
import { remoteDaemons } from '../remote-daemons/registry.ts';
import { join, resolve } from 'node:path';
import { collectFamilyOperations, type FamilyOperationContext } from './family-operations/index.ts';
import type { SpaceRpc, SpaceRpcFactory } from './space-rpc.ts';
import { createDatabaseOperationCatalog } from '../operations/database-catalog.ts';
import { neoUserFolder } from '../neo/folder.ts';
import { createNeoService, neoPacksExtension } from '../neo/packs/runtime.ts';
import type { OperationDefinition, OperationRegistry } from '../operations/registry.ts';
import { createDaemonExtensionsOperation, type DaemonExtensions } from '../extensions/contract.ts';
import type { DriverCheck } from '../drivers/types.ts';
import { refreshNeoDriverWork, startDriverRefresh } from '../neo/driver-refresh.ts';
import { NEO_PACK_SWEEP, schedulePackSweep, sweepNeoPacks } from '../neo/pack-sweep.ts';
import { NEO_REQUEST_REPLY } from '../neo/request-todo.ts';
import {
  NEO_GOAL_ANSWER,
  NEO_GOAL_STEP_REPORT,
  runNeoGoalAnswer,
  runNeoGoalStepReport,
} from '../neo/goal-sink.ts';
import { invokeOperation } from '../operations/invoke.ts';
import {
  runTurnEmbedding,
  scheduleTurnEmbedding,
  WORK_TURN_EMBED,
} from '../drivers/turn-embedding.ts';
import {
  claudeProjectsRoot,
  runClaudeFeed,
  scheduleClaudeFeed,
  WORK_FEED_CLAUDE,
} from '../drivers/claude-feed.ts';
import {
  codexSessionsRoot,
  ownCodexSessions,
  runCodexFeed,
  scheduleCodexFeed,
  WORK_FEED_CODEX,
} from '../drivers/codex-feed.ts';
import { ensureNeoProject, fileNeoSessions, neoFolder } from '../neo/folder.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { workStartedSessionReads } from '../../storage/repositories/work-started-sessions-worker.ts';
import { CLAUDE_DESKTOP_SESSIONS, ownClaudeSessions } from './family-operations/drivers.ts';
import { neoCoordinatorBinding } from '../neo/session-policy.ts';
import { createNeoOperations, neoReorganizeRuntime } from '../neo/operations.ts';
import { createNeoProjectsReorganizer } from '../neo/reorganize-operation.ts';
import {
  NEO_REORGANIZE_IDLE_MS,
  NEO_TOPICS_REORGANIZE_NIGHTLY,
  runNeoNightlyReorganize,
  scheduleNeoNightlyReorganize,
} from '../neo/reorganize-nightly.ts';
import { loadNeoFilePacks } from '../neo/packs/file-packs.ts';
import { adoptNeoFilePacks } from '../neo/packs/index.ts';
import { getDataDir } from '../data-dir.ts';
import { setupOperationHandlers } from './operation-handlers.ts';
import type { UpgradeIdentity } from '../pairing/upgrade-auth.ts';
import type { MessageHub } from '@hyperneo/shared';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import type { DaemonCommandMap, InternalCommandBus } from '../internal-command-bus.ts';
import type { SessionManager } from '../session-manager.ts';
import type { AuthManager } from '../auth-manager.ts';
import type { SettingsManager } from '../settings-manager.ts';
import type { Config } from '../../config.ts';
import type { Database } from '../../storage/database.ts';
import type { ReactiveDatabase, TableChangeEvent } from '../../storage/reactive-database.ts';

import { createCloneLifecycleEffects, setupSessionHandlers } from './session-handlers.ts';
import { createResolveClones } from '../session/clone-cascade.ts';
import { setupMessageHandlers } from './message-handlers.ts';
import { setupSystemHandlers } from './system-handlers.ts';
import { setupAuthHandlers } from './auth-handlers.ts';
import { registerMcpHandlers } from './mcp-handlers.ts';
import { publishGlobalSettings, registerSettingsHandlers } from './settings-handlers.ts';
import { registerCustomEndpointHandlers } from './custom-endpoint-handlers.ts';
import { registerVoiceHandlers } from './voice-handlers.ts';
import { createVoiceTestOperations } from '../voice/test-operations.ts';
import { createVoicePresetOperation } from '../voice/apply-preset-operation.ts';
import { createVoiceSetPartOperation } from '../voice/set-part-operation.ts';
import { setupProviderHandlers } from './provider-handlers.ts';
import { ProviderCredentialManager } from '../credentials/provider-credential-manager.ts';
import { setupRewindHandlers } from './rewind-handlers.ts';
import type { GitHubService } from '../github/github-service.ts';
import { Logger } from '../logger.ts';
import { setupDialogHandlers } from './dialog-handlers.ts';
import { setupQuestionHandlers } from './question-handlers.ts';
import type { JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import type { JobQueueProcessor } from '../../storage/job-queue-processor.ts';
import { setupLiveQueryHandlers } from './live-query-handlers.ts';
import { readLiveSessionList } from '../../storage/repositories/session-list-live-read.ts';
import { setupReferenceHandlers } from './reference-handlers.ts';
import type { FileIndex } from '../file-index.ts';
import { LiveQueryEngine } from '../../storage/live-query.ts';
import type { McpImportService } from '../mcp/index.ts';
import { registerAppMcpHandlers, setupAppMcpHandlers } from './app-mcp-handlers.ts';
import { registerSkillHandlers } from './skill-handlers.ts';
import type { SkillsManager } from '../skills-manager.ts';
import { setupWorkspaceHandlers } from './workspace-handlers.ts';
import { setupGitHandlers } from './git-handlers.ts';
import { WorkspaceHistoryRepository } from '../../storage/repositories/workspace-history-repository.ts';
import { ExternalEventExtensionConfigStore } from '../external-events/extension-config-store.ts';
import {
  isHttpExtension,
  isRpcExtension,
  type ExternalEventExtensionManager,
} from '../external-events/extension-manager.ts';
import type { ExternalEventExtensionContext } from '../external-events/types.ts';

export interface RPCHandlerDependencies {
  admitCodexWork?: <T>(send: () => Promise<T>) => Promise<T>;
  codexSetup?: ReturnType<typeof createCodexSetup>;
  setupLinkOperation?: OperationDefinition;
  extensions: DaemonExtensions;
  watchSessionRepo?: (owner: string, repo: string) => Promise<string | null>;
  messageHub: MessageHub;
  deviceOf: (clientId: string) => UpgradeIdentity | null;
  sessionManager: SessionManager;
  authManager: AuthManager;
  credentialManager?: ProviderCredentialManager;
  settingsManager: SettingsManager;
  config: Config;
  internalEventBus: InternalEventBus<DaemonInternalEventMap>;
  commandBus: InternalCommandBus<DaemonCommandMap>;
  externalEventExtensionManager: ExternalEventExtensionManager;
  externalEventExtensionConfigStore: ExternalEventExtensionConfigStore;
  externalEventExtensionContext: ExternalEventExtensionContext;
  db: Database;
  gitHubService?: GitHubService;
  jobQueue: JobQueueRepository;
  jobProcessor: JobQueueProcessor;
  restartCutSessionIds?: readonly string[];
  reactiveDb: ReactiveDatabase;
  liveQueries: LiveQueryEngine;
  skillsManager: SkillsManager;
  mcpImportService: McpImportService;
  mcpOAuthOperations?: ReturnType<
    typeof import('../connections/mcp-oauth-operations.ts').createMcpOAuthOperations
  >['operations'];
  oxapSettings?: OxapSettingsDeps;
  fileIndex: FileIndex;
}

import type { OxapSettingsDeps } from '../oxap/oxap-settings.ts';

const log = new Logger('rpc-handlers');

export function setupExternalEventExtensionHandlers(deps: RPCHandlerDependencies): void {
  deps.messageHub.onRequest('externalEvents.extensions.list', async () => {
    const extensions = [];
    for (const extension of deps.externalEventExtensionManager.getAll()) {
      const config = await deps.externalEventExtensionConfigStore.getGlobalConfig(
        extension.sourceId
      );
      extensions.push({
        source: extension.sourceId,
        status: deps.externalEventExtensionManager.isStarted(extension.sourceId)
          ? 'started'
          : 'stopped',
        config,
      });
    }
    return { extensions };
  });

  deps.messageHub.onRequest('externalEvents.extensions.setGlobalEnabled', async (data) => {
    const params = data as { source?: string; enabled?: boolean };
    if (!params.source || typeof params.enabled !== 'boolean') {
      throw new Error('source and enabled are required');
    }
    const extension = deps.externalEventExtensionManager.getExtension(params.source);
    if (!extension)
      throw new Error(`External event extension "${params.source}" is not registered`);
    const current = await deps.externalEventExtensionConfigStore.getGlobalConfig(params.source);
    const config = { ...current, globallyEnabled: params.enabled };
    if (params.enabled) {
      await deps.externalEventExtensionConfigStore.setGlobalConfig(params.source, config);
      try {
        await deps.externalEventExtensionManager.startExtension(
          params.source,
          deps.externalEventExtensionContext
        );
        if (isHttpExtension(extension)) {
          deps.externalEventExtensionManager.registerRoutes(
            extension.routes,
            deps.externalEventExtensionContext
          );
        }
        if (isRpcExtension(extension) && config.capabilities.rpcConfig) {
          deps.externalEventExtensionManager.registerRpcHandlers(
            params.source,
            deps.messageHub,
            deps.externalEventExtensionContext
          );
        }
      } catch (error) {
        await deps.externalEventExtensionConfigStore.setGlobalConfig(params.source, current);
        await deps.externalEventExtensionManager.stopExtension(params.source);
        throw error;
      }
    } else {
      try {
        await deps.externalEventExtensionManager.stopExtension(params.source);
      } finally {
        await deps.externalEventExtensionConfigStore.setGlobalConfig(params.source, config);
      }
    }
    return { source: params.source, globallyEnabled: params.enabled };
  });
}

export type RPCHandlerCleanup = () => void | Promise<void>;

export interface RPCHandlerSetupResult<SpaceServices> {
  cleanup: RPCHandlerCleanup;
  drainTodoStarts: () => Promise<void>;
  space?: SpaceServices;
  sessionScheduler: SessionScheduler;
  handlePeerMessage: (req: Request) => Promise<Response>;
  frontInference: ReturnType<typeof createNeoFrontHandler>;
  driverRefresh: () => ReturnType<typeof refreshNeoDriverWork>;
  prepareNeoInput: ReturnType<typeof createNeoService>['speech']['prepareInput'];
  attendPollingConcern: (event: NeoAttentionEvent) => Promise<unknown>;
  attendSessionExternalEvent: (delivery: SessionEventDelivery) => Promise<boolean>;
  attendSessionAttention: AttendSessionAttention;
}

export async function setupRPCHandlers<SpaceServices = never>(
  deps: RPCHandlerDependencies,
  spaceRpc?: SpaceRpcFactory<SpaceServices>
): Promise<RPCHandlerSetupResult<SpaceServices>> {
  let space: SpaceRpc<SpaceServices> | undefined;
  const persistToolPreferences: SessionToolPreferenceWriter = (id, request, tools) =>
    createSessionToolPreferenceWriter(deps.db, async () => {
      const stored = deps.db.getSession(id);
      if (!stored) return;
      const live = new Set([
        space?.sessionSpace.liveSession(id),
        deps.sessionManager.getCachedSession(id),
      ]);
      for (const session of live)
        if (session)
          session.getSessionData().config = {
            ...session.getSessionData().config,
            toolSelection: stored.config.toolSelection,
            tools: stored.config.tools,
          };
      await deps.internalEventBus.publish('session.updated', {
        sessionId: id,
        source: 'tool-preferences',
        session: { config: stored.config },
      });
      if (request.kind === 'skills')
        await (
          space?.sessionSpace.liveSession(id) ?? deps.sessionManager.getCachedSession(id)
        )?.refreshToolsContextUsage();
    })(id, request, tools);
  const preferenceWrites = new Map<string, Promise<unknown>>();
  const exclusiveToolPreferences = <T>(id: string, write: () => Promise<T>): Promise<T> => {
    const previous = preferenceWrites.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(write);
    preferenceWrites.set(id, next);
    void next
      .finally(() => {
        if (preferenceWrites.get(id) === next) preferenceWrites.delete(id);
      })
      .catch(() => {});
    return next;
  };
  const writeToolPreferences: SessionToolPreferenceWriter = (id, request, tools) =>
    exclusiveToolPreferences(id, () => persistToolPreferences(id, request, tools));
  setupMessageHandlers(deps.messageHub, deps.sessionManager, deps.db);
  const { invoke } = setupOperationHandlers(
    deps.messageHub,
    () => deps.sessionManager.getOperationRegistry(),
    deps.deviceOf
  );
  setupSystemHandlers(deps.messageHub, deps.sessionManager, () => deps.db.getDataMigrationStatus());
  setupAuthHandlers(
    deps.messageHub,
    deps.authManager,
    deps.credentialManager,
    deps.internalEventBus,
    deps.db.providers
  );
  registerMcpHandlers(deps.messageHub, deps.sessionManager, writeToolPreferences);
  registerSettingsHandlers(
    deps.messageHub,
    deps.settingsManager,
    deps.internalEventBus,
    deps.db,
    deps.credentialManager,
    () => neoService.installedPacks(),
    async (host) => {
      await neoService.openDefault();
      return neoService.attend({
        kind: 'voice.key.saved',
        subject: { type: 'voice-host', id: host },
        since: Date.now(),
        facts: {},
      });
    }
  );
  registerCustomEndpointHandlers(
    deps.messageHub,
    deps.settingsManager,
    deps.internalEventBus,
    deps.db,
    deps.credentialManager
  );
  registerVoiceHandlers(deps.messageHub, deps.settingsManager, deps.credentialManager, {
    db: deps.db.getDatabase(),
    deviceOf: deps.deviceOf,
  });

  const providerCredentialManager =
    deps.credentialManager ?? ProviderCredentialManager.create(deps.db.getDatabase());
  setupProviderHandlers({
    messageHub: deps.messageHub,
    providerRepo: deps.db.providers,
    credentialManager: providerCredentialManager,
    internalEventBus: deps.internalEventBus,
    oxapSettings: deps.oxapSettings,
  });

  setupRewindHandlers(deps.messageHub, deps.sessionManager, deps.internalEventBus);

  setupDialogHandlers(deps.messageHub);

  setupQuestionHandlers(deps.messageHub, deps.sessionManager, deps.internalEventBus);

  setupReferenceHandlers(deps.messageHub, {
    sessionManager: deps.sessionManager,
    workspaceRoot: deps.config.workspaceRoot,
    fileIndex: deps.fileIndex,
  });

  const unsubLiveQuery = setupLiveQueryHandlers(
    deps.messageHub,
    deps.liveQueries,
    deps.db.getDatabase(),
    (args) => deps.db.getMessageFeedAsync(args),
    (includeArchived) => deps.db.gateway.call(readLiveSessionList, 'read', includeArchived)
  );

  registerAppMcpHandlers(deps.messageHub, {
    db: deps.db,
    internalEventBus: deps.internalEventBus,
    invoke,
  });

  setupAppMcpHandlers(deps.messageHub, deps.internalEventBus, deps.db, writeToolPreferences);

  setupExternalEventExtensionHandlers(deps);

  registerSkillHandlers(deps.messageHub, deps.skillsManager, deps.internalEventBus, undefined);

  const workspaceHistoryRepo = new WorkspaceHistoryRepository(deps.db.getDatabase());
  setupWorkspaceHandlers(
    deps.messageHub,
    workspaceHistoryRepo,
    deps.mcpImportService,
    deps.internalEventBus
  );

  setupGitHandlers(
    deps.messageHub,
    deps.sessionManager.getWorktreeManager(),
    deps.sessionManager,
    (sessionId) => !!neoCoordinatorBinding(deps.db, sessionId)
  );

  space = await spaceRpc?.(deps, {
    readGithubPr: (url, workspacePath) => neoService.readConnectorPr(url, workspacePath),
    readGithubReviewThreads: (url, workspacePath) =>
      neoService.readReviewThreads(url, workspacePath),
  });
  const stagedDirectory = stagedAttachmentDirectory(deps.config.dbPath);
  const stagedImages = createStagedImages(stagedDirectory);
  setupSessionHandlers(
    deps.messageHub,
    deps.sessionManager,
    deps.internalEventBus,
    space?.membership,
    undefined,
    {
      writeToolPreferences,
      stagedImages,
      adoptNeoPick: (sessionId, pick) => neoService.adoptSessionPick(sessionId, pick),
      ensureSession: async (target) => {
        if (space) return space.ensureSession(target);
        const sessionId = target.kind === 'session' ? target.sessionId : null;
        return sessionId && (await deps.sessionManager.getSessionAsync(sessionId))
          ? { kind: 'resolved', sessionId, created: false }
          : { kind: 'unresolved', reason: 'Session not found' };
      },
      resolveClones:
        space?.resolveClones ??
        createResolveClones({
          listChildren: (parentId) => deps.db.listChildSessions(parentId),
          ownsActiveGoal: (sessionId) => deps.db.ownsActiveGoal(sessionId),
          detach: (sessionId) => deps.db.detachSessionFromParent(sessionId),
          ...createCloneLifecycleEffects(
            deps.sessionManager,
            undefined,
            deps.internalEventBus,
            (id) => deps.db.getSession(id)
          ),
        }),
      listClones: (parentId) => deps.db.listChildSessions(parentId),
      primaryAgentFor: (sessionId) => space?.primaryAgentFor(sessionId) ?? null,
      runsGoal: (sessionId) => deps.db.ownsActiveGoal(sessionId),
    }
  );

  const claudeInbox = createClaudeInboxDriver({
    name: claudeInboxName(resolve(deps.config.dbPath)),
    routes: new ClaudeInboxRouteRepository(deps.db.getDatabase()),
    registrationsDir: join(homedir(), '.claude', 'sessions'),
    liveSessions: sharedLiveSessions(spawnProcess).fresh,
    hasSession: (sessionId) => {
      const session = deps.sessionManager.getSessionFromDB(sessionId);
      return !!session && !['archived', 'ended'].includes(session.status);
    },
    hasRemoteDaemon: (daemonId) => remoteDaemons.has(daemonId),
    handoff: (args) => handoffPromptToMailbox({ ...args, jobQueue: deps.jobQueue }),
    forwardRemote: createRemoteSendForwarder(remoteDaemons),
    onError: (error) => log.warn('Claude inbox reply could not be persisted', error),
  });
  void claudeInbox.listen().catch((error) => log.warn('Claude reply inbox not reopened', error));
  const claudeDesktopMods = createClaudeDesktopModsDriver({
    db: deps.db.getDatabase(),
    env: process.env,
    registrationsDir: join(homedir(), '.claude', 'sessions'),
    liveSessions: sharedLiveSessions(spawnProcess).listed,
    hasSession: (id) => {
      const session = deps.sessionManager.getSessionFromDB(id);
      return !!session && !['archived', 'ended'].includes(session.status);
    },
    onError: (error) => log.warn('Claude Desktop mods bridge unavailable', error),
  });
  void sharedLiveSessions(spawnProcess)
    .listed()
    .catch(() => {});
  const sessionScheduler = new SessionScheduler(deps.db.getDatabase(), deps.jobQueue, deps.db);
  const driverCleanup: (() => Promise<void>)[] = [];
  const driverChecks: DriverCheck[] = [];
  const familyContext: FamilyOperationContext = {
    driverCleanup,
    driverChecks,
    sessionScheduler,
    neoPacks: () => neoService.packs(),
    extensionAdapters: (host) => deps.extensions.adapters(host),
    claudeDesktopMods,
    claudeInbox,
    deps,
    sessionSpace: space?.sessionSpace,
  };
  const neoService = createNeoService(
    deps.db,
    deps.sessionManager,
    deps.messageHub,
    deps.internalEventBus,
    (settings) => publishGlobalSettings(deps.internalEventBus, settings, deps.credentialManager),
    neoUserFolder(deps.config.workspaceRoot)
  );
  await moveNeoFolder({
    db: deps.db,
    bindingSessionId: neoService.repo.defaultBinding()?.sessionId,
    homeConflictCardOpen: neoService.todos
      .openQuestionChecks()
      .some(({ question }) => question.cause === NEO_HOME_CONFLICT),
    warn: (message, error) => log.warn(message, error),
  });
  neoService.registerTurnContext();
  deps.sessionManager.setOperationGuard(neoService.matterGuard());
  deps.extensions.register(neoPacksExtension(neoService));
  const neoMemories = new NeoMemoryRepository(deps.db.gateway);
  const memoryReview = {
    scheduler: sessionScheduler,
    db: deps.db,
    sessions: deps.sessionManager,
    memories: () => neoMemories.list(),
    rules: () => neoService.standingRules(),
    notify: neoService.notifyPublicationsChanged,
    packs: () => neoService.packs(),
    desktopSweep: neoService.sweepDesktopTabs,
  };
  sessionScheduler.registerSource(memoryReviewSource(memoryReview));
  deps.reactiveDb.on('change:neo_session_messages', () => neoService.notifyChanged());
  deps.reactiveDb.on('change:pack_coding_todos', () => neoService.notifyChanged());
  neoService.filePacks = adoptNeoFilePacks(
    loadNeoFilePacks({
      root: join(getDataDir(), 'neo-packs'),
      warn: (id, error) => log.warn(`Neo file pack ${id} was not loaded`, error),
    })
  );
  const storedRootFolder = await deps.db.gateway.run(neoRootFolderRead, null);
  const resolveNeoRootFolder = () =>
    deps.db.gateway.run(neoRootFolderRead, null).then((folder) => folder ?? neoFolderPath());
  let cachedHome: { root: string; home: NeoHomeRepository } | undefined;
  const neoHome = async () => {
    const root = await resolveNeoRootFolder();
    if (cachedHome?.root !== root) {
      cachedHome = { root, home: new NeoHomeRepository(root, neoService.repo, neoService.todos) };
    }
    return cachedHome.home;
  };
  if (deps.codexSetup) {
    deps.codexSetup.bindQuestion(
      codexSetupQuestion(neoService.todos, () => neoService.openDefault())
    );
    const unsubscribe = deps.internalEventBus.subscribe(
      'neo.changed',
      () => {
        if (deps.settingsManager.getGlobalSettings().codexAppServerBridge?.decision === 'asked')
          deps.codexSetup?.check();
      },
      { subscriberName: 'codex-setup-question' }
    );
    driverCleanup.push(async () => unsubscribe());
  }
  const startupTasks: Promise<void>[] = [];
  const boundFamilyContext: FamilyOperationContext = {
    ...familyContext,
    startupTasks,
    workCleanupAttention: (event) => neoService.attention(event, Date.now()),
    neoAttention: (event) => neoService.attention(event, Date.now()),
    workerNameSource: (read) => {
      neoService.workerNames = read;
    },
    workAdapters: (read) => {
      neoService.workAdapters = read;
    },
    defaultNeoSession: () => neoService.defaultSessionId(),
    desktopQueued: neoService.desktopQueued,
    neoChanged: () => neoService.notifyChanged(),
    neoSessionLinkChanged: neoService.notifySessionLinkChanged,
    ensureNeo: () => neoService.openDefault(),
    executionPreparations: () => neoService.packs(),
  };
  const familyOperations = [
    createCodexSetupOperation(deps.codexSetup),
    ...(deps.setupLinkOperation ? [deps.setupLinkOperation] : []),
    createSessionToolActivationOperation({
      write: persistToolPreferences,
      exclusive: exclusiveToolPreferences,
      getLiveSession: (id) =>
        space?.sessionSpace.liveSession(id) ?? deps.sessionManager.getCachedSession(id),
    }),
    ...collectFamilyOperations(boundFamilyContext),
    ...(space?.familyOperations(boundFamilyContext) ?? []),
    ...deps.extensions.operations(),
    createDaemonExtensionsOperation(deps.extensions),
    createMemoryReviewDoneOperation({
      ...memoryReview,
      reportFolder: () => resolveNeoRootFolder().then((folder) => join(folder, 'morning-reviews')),
    }),
    ...createNeoOperations(
      neoService,
      codingProjectIdentity,
      readCodingTodoWorker,
      stagedImages,
      stagedDirectory
    ),
    ...createVoiceTestOperations(deps.settingsManager, providerCredentialManager),
    createVoicePresetOperation(deps.db.gateway, (settings) =>
      publishGlobalSettings(deps.internalEventBus, settings, deps.credentialManager)
    ),
    createVoiceSetPartOperation(deps.db.gateway, (settings) =>
      publishGlobalSettings(deps.internalEventBus, settings, deps.credentialManager)
    ),
    ...createNeoHomeOperations(neoService, neoHome),
    createNeoHomeGithubOperation(neoService, neoHome),
    ...createSessionScheduleOperations(sessionScheduler),
    createContextHandoffOperation(deps.db, (id) => deps.sessionManager.getCachedSession(id)),
  ];
  await neoService.attentionClone.recover();
  await Promise.all(startupTasks);
  await deps.sessionManager.nightlyReview.recover();
  sessionScheduler.recover();
  const ensureNeoMemoryReview = async () => {
    try {
      ensureMemoryReview(memoryReview, await neoService.defaultSessionIdAsync());
    } catch (error) {
      log.warn('Neo memory review schedule not ensured', error);
    }
  };
  await ensureNeoMemoryReview();
  let progressRefresh: Promise<void> | undefined;
  const progressRequested = new Set<string | undefined>();
  let progressClosed = false;
  const refreshScheduleProgress = (sessionId?: string) => {
    progressRequested.add(sessionId);
    if (progressRefresh || progressClosed) return;
    progressRefresh = (async () => {
      while (progressRequested.size && !progressClosed) {
        const targets = progressRequested.has(undefined) ? [undefined] : [...progressRequested];
        progressRequested.clear();
        for (const target of targets) await sessionScheduler.refreshProgress(target);
      }
    })()
      .catch((error) => log.warn('Schedule progress refresh failed', error))
      .finally(() => {
        progressRefresh = undefined;
        if (progressRequested.size && !progressClosed) refreshScheduleProgress();
      });
  };
  const onScheduleProgress = (...args: unknown[]) => {
    const { tables, scope } = args[0] as TableChangeEvent;
    if (
      tables.some((table) =>
        ['neo_goals', 'goal_journal', 'neo_matters', 'neo_todos'].includes(table)
      )
    )
      refreshScheduleProgress();
    else if (tables.includes('sdk_messages')) refreshScheduleProgress(scope?.sessionId);
  };
  deps.reactiveDb.on('change', onScheduleProgress);
  const offScheduleProgress = deps.internalEventBus.subscribe(
    'neo.changed',
    () => {
      void ensureNeoMemoryReview();
      refreshScheduleProgress();
    },
    { subscriberName: 'session-schedule-progress' }
  );
  driverCleanup.push(async () => {
    progressClosed = true;
    offScheduleProgress();
    deps.reactiveDb.off('change', onScheduleProgress);
    await progressRefresh;
  });

  if (space)
    space.complete(familyOperations, neoService.handleWorkerQuestion, (prUrl) =>
      neoService.readPrState(prUrl)
    );
  else {
    let registry: OperationRegistry | undefined;
    deps.sessionManager.setDefaultOperationRegistryProvider(
      () =>
        (registry ??= createDatabaseOperationCatalog(
          deps.db,
          deps.jobQueue,
          { workerReport: neoService.handleWorkerQuestion },
          familyOperations
        ))
    );
  }

  if (process.env.NODE_ENV !== 'test') {
    const rootFolder = ensureNeoProject(
      deps.db.workspaceHistory,
      () => storedRootFolder ?? neoFolder()
    );
    void fileNeoSessions(deps.db, neoService.repo, rootFolder)
      .catch((error) => log.warn('Neo sessions not filed', error))
      .then(() => neoService.openDefault())
      .catch((error) => log.warn('Neo default session not opened', error));
  }
  void neoService.recover();
  deps.jobProcessor.register(NEO_PACK_SWEEP, () => sweepNeoPacks(deps.jobQueue, neoService));
  deps.jobProcessor.register(NEO_REQUEST_REPLY, (job) => neoService.deliverRequestReply(job));
  deps.jobProcessor.register(NEO_GOAL_STEP_REPORT, (job) =>
    runNeoGoalStepReport(job, (name, input, caller) =>
      invokeOperation(deps.sessionManager.getOperationRegistry(), name, input, caller)
    )
  );
  deps.jobProcessor.register(NEO_GOAL_ANSWER, (job) =>
    runNeoGoalAnswer(job, (name, input, caller) =>
      invokeOperation(deps.sessionManager.getOperationRegistry(), name, input, caller)
    )
  );
  await schedulePackSweep(deps.jobQueue, 0);
  const reorganizeTopics = createNeoProjectsReorganizer(
    neoReorganizeRuntime(neoService, codingProjectIdentity)
  );
  deps.jobProcessor.register(NEO_TOPICS_REORGANIZE_NIGHTLY, (job) =>
    runNeoNightlyReorganize(job, deps.jobQueue, {
      now: () => Date.now(),
      lastHumanAt: () => neoService.todos.read('lastNeoHumanPromptAt'),
      reorganize: () => reorganizeTopics({ apply: 'unattended' }),
      log: (line) => neoService.logReorganize(line),
      topics: () => neoService.todos.read('pickedTopics'),
      wake: (key, text) => neoService.wakeNeo(key, text),
    })
  );
  await scheduleNeoNightlyReorganize(deps.jobQueue, Date.now() + NEO_REORGANIZE_IDLE_MS, null);
  deps.jobProcessor.register(WORK_TURN_EMBED, () =>
    runTurnEmbedding(deps.jobQueue, deps.db, deps.db.getEmbedder())
  );
  const startedWork = () =>
    deps.settingsManager.getGlobalSettings().workFeedScope === 'own'
      ? gatewayFor(deps.db.getDatabase()).call(workStartedSessionReads, 'startedWork')
      : null;
  deps.jobProcessor.register(WORK_FEED_CLAUDE, async () => {
    const started = await startedWork();
    return {
      ...(await runClaudeFeed(
        deps.jobQueue,
        deps.db.getDatabase(),
        claudeProjectsRoot(),
        Date.now(),
        started && (await ownClaudeSessions(started, CLAUDE_DESKTOP_SESSIONS))
      )),
    };
  });
  deps.jobProcessor.register(WORK_FEED_CODEX, async () => {
    const started = await startedWork();
    return {
      ...(await runCodexFeed(
        deps.jobQueue,
        deps.db.getDatabase(),
        codexSessionsRoot(),
        Date.now(),
        started && ownCodexSessions(started)
      )),
    };
  });
  if (process.env.NODE_ENV !== 'test') {
    await scheduleTurnEmbedding(deps.jobQueue);
    await scheduleCodexFeed(deps.jobQueue);
    await scheduleClaudeFeed(deps.jobQueue);
  }

  const stopDriverRefresh = startDriverRefresh(deps.jobQueue, driverChecks);
  return {
    drainTodoStarts: neoService.todoRunner.drainStarts,
    cleanup: async () => {
      stopDriverRefresh();
      try {
        try {
          try {
            await Promise.all([
              ...driverChecks.map((check) => check.close?.()),
              ...driverCleanup.map((close) => close()),
            ]);
          } finally {
            await claudeDesktopMods?.close();
          }
        } finally {
          await claudeInbox.close();
        }
      } finally {
        await neoService.dispose();
        await space?.stop();
        unsubLiveQuery();
      }
    },
    space: space?.services,
    sessionScheduler,
    attendPollingConcern: (event: NeoAttentionEvent) => neoService.attend(event),
    attendSessionExternalEvent: async (delivery) => {
      if (delivery.sessionId !== neoService.defaultSessionId()) return false;
      const outcome = await neoService.attend(neoExternalEventAttention(delivery, Date.now()));
      if ('dropped' in outcome) throw new Error(outcome.dropped);
      return true;
    },
    attendSessionAttention: async (sessionId, event) => {
      if (sessionId !== neoService.defaultSessionId()) return false;
      const outcome = await neoService.attend(event);
      if ('dropped' in outcome) {
        if (outcome.dropped === 'target_gone' || outcome.dropped === 'no_session')
          return 'target_gone';
        throw new Error(outcome.dropped);
      }
      return true;
    },
    handlePeerMessage: createPeerMessageRoute(neoService),
    frontInference: createNeoFrontHandler(neoService),
    driverRefresh: () => refreshNeoDriverWork(neoService),
    prepareNeoInput: neoService.speech.prepareInput.bind(neoService.speech),
  };
}
