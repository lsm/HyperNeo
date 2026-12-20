import { getProviderRegistry } from '../../providers/registry.ts';
import { parseThinking } from '@hyperneo/shared/thinking';
import { getSessionInfo, unarchiveSession } from '@anthropic-ai/claude-agent-sdk';
import {
  currentPlanAttempt,
  neoPackPlanFacts,
  neoPlanCheckBrief,
  recordedPlanAttempt,
} from '../../neo/todo-follow-up.ts';
import { getBuiltInSpaceAgentTemplates } from '../../agents/template-manager.ts';
import { DESKTOP_WORKER_TEMPLATE_KEY } from '../../desktop/worker-profile.ts';
import { deriveWorkerDisallowedTools } from '../../agents/tool-policy.ts';
import { qualifyRemoteOrigin, renderRemoteAddress } from '../../mailbox/address.ts';
import { WORK_HANDOFF_ATTENTION } from '../../mailbox/entry.ts';
import { proposalQuestionId, requireAcceptedAsk } from '../../neo/proposal.ts';
import { NeoSessionMessageRepository } from '../../../storage/repositories/neo-session-message-repository.ts';
import {
  NeoTodoSessionRepository,
  neoWorkerKey,
} from '../../../storage/repositories/neo-todo-session-repository.ts';
import { getDataDir } from '../../data-dir.ts';
import {
  createWorkerInputDelivery,
  registerWorkerInputDelivery,
} from '../../drivers/worker-input-delivery.ts';
import { expectedReportLanguage } from '../../neo/question-operations.ts';
import { neoUserFolder } from '../../neo/folder.ts';
import { createWorkerNameSource } from '../../drivers/worker-names.ts';
import { createCursorDiscovery } from '../../drivers/cursor-discovery.ts';
import { PACKAGE_DOWNLOAD_WAIT_MS } from '../../agent/npm-package-download.ts';
import { findExecutable } from '../../drivers/find-executable.ts';
import { createAntigravityAdapter } from '../../drivers/antigravity-adapter.ts';
import {
  antigravityDesktopStatePath,
  createAntigravityDesktopDiscovery,
} from '../../drivers/antigravity-desktop-discovery.ts';
import {
  createCursorDesktopDiscovery,
  cursorDesktopStatePath,
} from '../../drivers/cursor-desktop-discovery.ts';
import { gitWorktreeProject } from '../../drivers/worktree-project.ts';
import { resolveNewSessionModel } from '../../session/new-session-model.ts';
import { sdkPendingRemoval } from '../../../storage/repositories/sdk-message-transactions.ts';
import { copilotOwnsSession } from '../../drivers/copilot-find.ts';
import { createDriverHealthRuntime } from '../../drivers/driver-health-runtime.ts';
import {
  claudeLoginUsageSource,
  createClaudeLoginUsage,
} from '../../drivers/claude-login-usage.ts';
import { codexLoginUsageSource, createCodexLoginUsage } from '../../drivers/codex-login-usage.ts';
import type { DriverLimitRecorder } from '../../drivers/driver-limit.ts';
import { gateLimitedDriver } from '../../drivers/driver-limit-gate.ts';
import { createWorkCleanupRuntime } from '../../work-cleanup/runtime.ts';
import { startCuChecker } from '../../drivers/codex-cu-reaper.ts';
import { startBackgroundIdleStop } from '../../drivers/claude-background-idle-stop.ts';
import { startStarterKeepalive } from '../../drivers/claude-starter-keepalive.ts';
import { createCopilotAdapter } from '../../drivers/copilot-adapter.ts';
import {
  copilotDesktopStatePath,
  createCopilotDesktopAdapter,
} from '../../drivers/copilot-desktop-adapter.ts';
import { antigravityDesktopControlAvailable } from '../../drivers/antigravity-desktop-channel.ts';
import { copilotDesktopControlAvailable } from '../../drivers/copilot-desktop-channel.ts';
import { desktopAppLauncher } from '../../drivers/desktop-app-connection.ts';
import {
  codexAppServerSocketPath,
  codexWorkerHome,
  copilotWorkerDirectory,
} from '../../drivers/worker-directories.ts';
import { workerRoot } from '../../data-dir.ts';
import { ensureCodexDesktopProject } from '../../drivers/codex-desktop-project.ts';
import { neoWorkerPermissionMode } from '@hyperneo/shared/types/settings';
import { withdrawOwnedInput } from '../../drivers/owned-input-withdrawal.ts';
import { readWorkInput } from '../../../storage/work-input.ts';
import {
  workStartPreparation,
  type WorkExecutionPreparer,
} from '../../drivers/start-preparation.ts';
import { mirrorNeoWorkspaceProjectsAsync } from '../../neo/packs/coding/project-mirror-async.ts';
import { NeoRepository } from '../../../storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../storage/repositories/neo-ask-todo-repository.ts';
import { planSessionReuse, shouldOpenReuseQuestion } from '../../neo/session-reuse.ts';
import { neoMatterInputReads } from '../../../storage/repositories/neo-matter-input-worker.ts';
import { gatewayFor } from '../../../storage/db-gateway/db-gateway.ts';
import { Logger } from '../../logger.ts';
import {
  recordWorkDeliveryOutcome,
  WorkDeliveryInputRepository,
} from '../../../storage/repositories/work-delivery-input-repository.ts';
import {
  readQueuedDeliveries,
  retargetDeliveryInput,
} from '../../../storage/repositories/work-turn-todo-worker.ts';
import { readDriverOutcome } from '../../neo/driver-work.ts';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { createCodexStateSource } from '../../drivers/codex-state-source.ts';
import { homedir, hostname, totalmem, userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { messageSearchVectorReads } from '../../../storage/repositories/sdk-message-repository.ts';
import type { WorkChatKind, WorkChatMatch } from '../../../storage/work-chat-search.ts';
import {
  workStartedSessionReads,
  workStartedSessionWrites,
  type StartedWork,
} from '../../../storage/repositories/work-started-sessions-worker.ts';
import { resolveCopilotRuntime } from '../../providers/anthropic-copilot/copilot-cli-resolver.ts';
import {
  COPILOT_CLIENT,
  createCopilotDiscovery,
  listCopilotSessions,
  reuseCopilotSessionList,
} from '../../drivers/copilot-discovery.ts';
import {
  createClaudeDesktopAdapter,
  readClaudeDesktopRecords,
  sharedLiveSessions,
  type ClaudeDesktopAdapterDeps,
  type ClaudeRecordCache,
} from '../../drivers/claude-desktop-adapter.ts';
import { sessionNativeIdReads } from '../../../storage/repositories/session-native-ids-worker.ts';
import { createClaudeCodeAdapter } from '../../drivers/claude-code-adapter.ts';
import {
  ownedSessionWriter,
  recordHyperneoSessionChanges,
  startWorkSessionSync,
  syncClaudeOnChange,
  stopOrphanedSessions,
  workSessionRows,
} from '../../drivers/work-session-sync.ts';
import {
  readArchivedWorkSessionIds,
  readWorkSession,
  workSessionWrites,
} from '../../../storage/repositories/work-session-repository.ts';
import {
  runClaudeHelperArchive,
  runClaudeHelperUnarchive,
  withCheckedClaudeRemoteControl,
} from '../../drivers/claude-remote-control.ts';
import { createClaudeSessionStarter } from '../../drivers/claude-session-starter.ts';
import { createClaudeDesktopLinkHoldOperation } from '../../drivers/claude-desktop-link-hold.ts';
import {
  connectCodexAppServer,
  connectRecoveredCodexAppServer,
  startCodexBootstrapServer,
  syncOnCodexTurns,
} from '../../drivers/codex-app-server.ts';
import { startCodexDesktopTurn } from '../../drivers/codex-desktop-handoff.ts';
import {
  createCodexDesktopAdapter,
  type CodexDesktopAdapterDeps,
  type CodexSnapshot,
} from '../../drivers/codex-desktop-adapter.ts';
import {
  createCodexLiveRequests,
  readCodexOpenThread,
  type CodexLiveRequests,
} from '../../drivers/codex-live-requests.ts';
import { createFindWorkOperation } from '../../drivers/find-operation.ts';
import {
  createWorkActivityReadOperation,
  startWorkActivityPublish,
  WORK_ACTIVITY_CHANNEL,
} from '../../drivers/work-activity.ts';
import { createReadWorkOperation } from '../../drivers/read-operation.ts';
import { readHyperneoSession } from '../../../storage/repositories/hyperneo-adapter-reads.ts';
import {
  createHyperneoAdapter,
  compactHyperneoWorker,
  hyperneoSessionFact,
  type HyperneoSessionControl,
} from '../../drivers/hyperneo-adapter.ts';
import type { PlaceGroup, WorkAdapter, WorkRef, WorkSessionFact } from '../../drivers/types.ts';
import {
  createWorkVerbOperations,
  type WorkSendUncertainty,
  type WorkVerbDeps,
} from '../../drivers/work-operations.ts';
import { sessionSender } from '../../messaging/message-send.ts';
import { uncertainHandoffMessage } from '../../drivers/uncertain-handoff.ts';
import { renderAddress } from '../../mailbox/address.ts';
import { createWorkerOwnershipBackfillOperations } from '../../neo/worker-ownership-backfill.ts';
import { createWorkReconfigureOperation } from '../../drivers/work-reconfigure.ts';
import { createPrepareSendOperation } from '../../neo/todo-prepare-send.ts';
import { createWorkerReleaseOperation } from '../../neo/todo-release.ts';
import { createNeoSessionArchiveOperation } from '../../neo/session-archive-operation.ts';
import { createNeoSessionUnarchiveOperation } from '../../neo/session-unarchive-operation.ts';
import { reject } from '../../drivers/work-operations.ts';
import { handoffPromptToMailbox } from '../../mailbox/handoff.ts';
import { createOperationInvoker, invokeOperation } from '../../operations/invoke.ts';
import type { OperationCaller, OperationDefinition } from '../../operations/registry.ts';
import { neoFolder } from '../../neo/folder.ts';
import { neoRootFolderRead } from '../../../storage/repositories/neo-root-folder-worker.ts';
import { neoStartPlace } from '../../neo/start-place.ts';
import { createCodingStartPlacePolicy } from '../../neo/packs/coding/start-place.ts';
import { remoteDaemons } from '../../remote-daemons/registry.ts';
import { spawnProcess } from '../../runtime-spawn/index.ts';
import { readClaudeRunningLink } from '../../drivers/claude-running-link.ts';
import { WorktreeManager } from '../../worktree-manager.ts';
import { readWorkTurnPage, type WorkTurnPage } from '../../../storage/work-turn-page.ts';
import type { SessionManager } from '../../session/session-manager.ts';
import { ModelUnavailableError } from '../../session/session-lifecycle.ts';
import { type ModelInfo, type Provider, type SessionConfig } from '@hyperneo/shared';
import type { FamilyOperationContext } from './context.ts';
import { embedQueryOrNull } from '../../../storage/vector-similarity.ts';
import { matchModelIdOrName, usableModels } from '../../usable-models.ts';
import { planWorkPlacement, type GitCheckout } from '../../drivers/work-placement.ts';
import { ExclusiveWorkspaceError } from '../../drivers/exclusive-worker-workspace.ts';
import { createUsageQueryOperation } from '../../usage/query.ts';

const WORK_CHAT_LIMIT = 200;
const log = new Logger('work-operations');
const SEARCH_REUSE_MS = 2_000;

export function newestAvailableModel(models: readonly ModelInfo[]): ModelInfo | null {
  return usableModels(models).reduce<ModelInfo | null>(
    (newest, model) => (!newest || model.releaseDate > newest.releaseDate ? model : newest),
    null
  );
}

async function readAvailableModels(): Promise<readonly ModelInfo[]> {
  const { getAvailableModels } = await import('../../model-service.ts');
  return getAvailableModels('global');
}

export async function resolveDriverModel(
  models: readonly ModelInfo[],
  requested: string,
  provider?: string
) {
  const { findInModels } = await import('../../model-service.ts');
  const available = usableModels(models).filter(
    (model) => !provider || model.provider === provider
  );
  const names = matchModelIdOrName(available, requested);
  if (names.length > 1)
    throw new ModelUnavailableError(
      `Model name '${requested}' is ambiguous: ${names.map((entry) => `${entry.id} (${entry.provider})`).join(', ')}. Choose an exact model ID.`
    );
  return names[0] ?? findInModels(available, requested) ?? null;
}

export async function createDriverSession(
  sessionManager: Pick<SessionManager, 'createSession' | 'getWorktreeManager'>,
  workspacePath: string,
  title: string,
  model?: string,
  availableModels: () => Promise<readonly ModelInfo[]> = readAvailableModels,
  provider?: string,
  effort?: string,
  inPlace = false,
  prepared?: { sessionId: string; projectPath: string },
  workerTemplate?: string,
  permissionMode?: SessionConfig['permissionMode'],
  exclusiveWorkspace?: true
): Promise<string> {
  const gitRoot = inPlace
    ? null
    : (await sessionManager.getWorktreeManager().detectGitSupport(workspacePath)).gitRoot;
  const placement = planWorkPlacement(await checkoutAt(gitRoot));
  if (
    exclusiveWorkspace &&
    (placement.kind !== 'worktree' ||
      realpathSync.native(workspacePath) !== realpathSync.native(placement.repo))
  )
    throw new ExclusiveWorkspaceError('Choose the source repository root for exclusive work.');
  const template = workerTemplate
    ? getBuiltInSpaceAgentTemplates().find(({ key }) => key === workerTemplate)
    : undefined;
  if (workerTemplate && !template) throw new Error(`Unknown worker template ${workerTemplate}.`);
  model ??= template?.model ?? undefined;
  const thinkingLevel = parseThinking(effort) ?? template?.thinkingLevel;
  const templateConfig: Partial<SessionConfig> | undefined = template
    ? {
        systemPrompt:
          template.key === DESKTOP_WORKER_TEMPLATE_KEY
            ? undefined
            : { type: 'preset', preset: 'claude_code', append: template.instructions },
        sdkToolsPreset: [],
        coordinatorMode: false,
        allowedTools: template.tools?.map((tool) =>
          tool === 'invoke' ? 'mcp__hyperneo-operations__invoke' : tool
        ),
        disallowedTools: deriveWorkerDisallowedTools(template.tools),
        settingSources: [],
      }
    : undefined;
  const create = (config?: Partial<SessionConfig>) =>
    sessionManager.createSession({
      workspacePath,
      title,
      ...(prepared
        ? { sessionId: prepared.sessionId, executionProjectPath: prepared.projectPath }
        : {}),
      worktreeMode: placement.kind === 'worktree' ? 'worktree' : 'direct',
      ...(exclusiveWorkspace ? { exclusiveWorkspace } : {}),
      toolProfile: template?.key === DESKTOP_WORKER_TEMPLATE_KEY ? 'desktop' : 'worker',
      ...(template ? { workerTemplate: template.key } : {}),
      ...(config || thinkingLevel || templateConfig || permissionMode
        ? {
            config: {
              ...templateConfig,
              ...config,
              ...(thinkingLevel ? { thinkingLevel } : {}),
              ...(permissionMode ? { permissionMode } : {}),
            },
          }
        : {}),
    });
  if (template?.key === DESKTOP_WORKER_TEMPLATE_KEY)
    return create(model ? { model, provider: provider as Provider | undefined } : undefined);
  const selected = model
    ? await resolveDriverModel(usableModels(await availableModels(), provider), model)
    : null;
  if (model && !selected) throw new ModelUnavailableError(`Model '${model}' is not available.`);
  return create(
    selected ? { model: selected.id, provider: selected.provider as Provider } : undefined
  );
}

async function checkoutAt(gitRoot: string | null): Promise<GitCheckout | null> {
  const repo = gitRoot ? await gitWorktreeProject(gitRoot) : null;
  return gitRoot && repo ? { repo, linked: repo !== gitRoot } : null;
}

async function readGitCheckout(folder: string): Promise<GitCheckout | null> {
  return checkoutAt((await new WorktreeManager().detectGitSupport(folder)).gitRoot);
}

export function hyperneoSessionControl(context: FamilyOperationContext): HyperneoSessionControl {
  const { sessionManager, internalEventBus, db } = context.deps;
  return {
    compact: async (ref) => {
      const session = await sessionManager.getSessionForControl(ref.id);
      if (!session || session.getSessionData().status === 'archived')
        return { ok: true, value: { compacted: false } };
      return compactHyperneoWorker(session, (complete) =>
        internalEventBus.subscribe('session.compacted', complete, {
          sessionId: ref.id,
          subscriberName: 'work.compact',
        })
      );
    },
    rename: async (ref, title) => {
      const session = sessionManager.getSessionFromDB(ref.id);
      if (!session) return reject('not_found', 'The session is gone.');
      await sessionManager.updateSession(ref.id, {
        title,
        metadata: { ...session.metadata, titleSetBy: 'user', titleGenerated: true },
      });
      return { ok: true, value: { renamed: true, title } };
    },
    withdraw: (sessionId, id, from) =>
      withdrawOwnedInput(sessionId, id, from, {
        db: db.getDatabase(),
        removeDeferred: async (target, dbId, jobId) => {
          const session = sessionManager.getCachedSession(target);
          if (session)
            return (await session.revokePendingDelivery(dbId, 'remove', 'deferred', jobId)).changed;
          const removed = await db.gateway.run(sdkPendingRemoval, {
            sessionId: target,
            messageDbId: dbId,
            mode: 'remove',
            expectedStatus: 'deferred',
            withdrawalJobId: jobId,
          });
          return !!removed?.uuid;
        },
      }),
    archive: async (ref, admit) => {
      const session = sessionManager.getSessionFromDB(ref.id);
      if (!session) return reject('not_found', 'The session is gone.');
      if (context.deps.db.listChildSessions(ref.id).length)
        return reject('unsupported', 'Archive sessions with clones in the session UI.');
      const refused = await admit();
      if (refused) return refused;
      const processing = sessionManager.getCachedSession(ref.id)?.getProcessingState().status;
      if (processing && !['idle', 'interrupted'].includes(processing))
        return reject('busy', 'The HyperNeo session still has a live turn.');
      if (session.status === 'archived') {
        const worktree = await sessionManager.cleanupArchivedWorktree(ref.id);
        return { ok: true, value: { archived: false, ...(worktree ? { worktree } : {}) } };
      }
      const worktree = await sessionManager.archiveSessionResources(ref.id, 'work_archive');
      return { ok: true, value: { archived: true, ...(worktree ? { worktree } : {}) } };
    },
    unarchive: async (ref) => {
      const restored = await sessionManager.getSessionLifecycle().unarchive(ref.id);
      if (!restored.success)
        return reject(restored.missing ? 'not_found' : 'not_open', restored.reason);
      const { unarchived, worktreeBaseBranch } = restored;
      return {
        ok: true,
        value: { unarchived, ...(worktreeBaseBranch ? { worktreeBaseBranch } : {}) },
      };
    },
    create: (
      workspacePath,
      title,
      model,
      provider,
      effort,
      inPlace,
      prepared,
      workerTemplate,
      permissionMode,
      exclusiveWorkspace
    ) =>
      createDriverSession(
        sessionManager,
        workspacePath,
        title,
        model,
        readAvailableModels,
        provider,
        effort,
        inPlace,
        prepared,
        workerTemplate,
        permissionMode,
        exclusiveWorkspace
      ),
    resolveModel: async (model, provider) =>
      resolveDriverModel(await readAvailableModels(), model, provider),
    resolveDefaultModel: async () => {
      const { decision } = await resolveNewSessionModel(
        undefined,
        undefined,
        db.getGlobalSettings(),
        context.deps.config.defaultModel
      );
      return decision.kind === 'model' && decision.provider
        ? { id: decision.id, provider: decision.provider }
        : decision.kind === 'unavailable'
          ? newestAvailableModel(await readAvailableModels())
          : null;
    },
    effort: (sessionId) =>
      parseThinking(sessionManager.getSessionFromDB(sessionId)?.config?.thinkingLevel) ?? null,
    model: (sessionId) => sessionManager.getSessionFromDB(sessionId)?.config?.model ?? null,
    desktopStartModel: (sessionId) =>
      sessionManager.getSessionFromDB(sessionId)?.metadata.desktopControlChain?.[0]?.model,
    provider: (sessionId) => sessionManager.getSessionFromDB(sessionId)?.config?.provider ?? null,
    chooseWorktree: async (sessionId) => {
      await sessionManager.getSessionLifecycle().completeWorktreeChoice(sessionId, 'worktree');
    },
    announce: (sessionId) => {
      const session = sessionManager.getSessionFromDB(sessionId);
      if (session)
        internalEventBus.publish('session.created', { sessionId, session }).catch(() => {});
    },
    dropRestartResume: (sessionId) => db.clearRestartResume(sessionId),
    interrupt: async (sessionId) => {
      const session = await sessionManager.getSessionForControl(sessionId);
      if (!session) return false;
      if (session.getProcessingState().status === 'rate_limit_cooldown')
        await session.cancelRateLimitRetry();
      await internalEventBus.publish('agent.interruptRequest', { sessionId });
      return (
        sessionManager.getCachedSession(sessionId) === session &&
        ['idle', 'interrupted'].includes(session.getProcessingState().status)
      );
    },
  };
}

export const CLAUDE_DESKTOP_SESSIONS = join(
  homedir(),
  'Library',
  'Application Support',
  'Claude',
  'claude-code-sessions'
);

export async function ownClaudeSessions(
  started: readonly StartedWork[],
  desktopSessionsDir: string
): Promise<Set<string>> {
  const desktop = new Set(
    started.flatMap((ref) => (ref.adapter === 'claude-desktop' ? [ref.id] : []))
  );
  const records = desktop.size ? await readClaudeDesktopRecords(desktopSessionsDir, new Map()) : [];
  return new Set([
    ...started.flatMap((ref) => (ref.adapter === 'claude-code' ? [ref.id] : [])),
    ...records.flatMap((record) =>
      desktop.has(record.sessionId) && record.cliSessionId ? [record.cliSessionId] : []
    ),
  ]);
}

function claudeCodeAdapters(
  searchChats: (text: string, kinds: readonly WorkChatKind[]) => Promise<readonly WorkChatMatch[]>,
  ownedSessions: () => Promise<ReadonlySet<string>>,
  inbox: FamilyOperationContext['claudeInbox'],
  desktop: WorkAdapter | undefined,
  usageLimited: DriverLimitRecorder
): WorkAdapter[] {
  const cache: ClaudeRecordCache = new Map();
  return [
    createClaudeCodeAdapter({
      usageLimited,
      sendInbox: inbox?.send,
      desktopSend: desktop?.send,
      desktopStatus: desktop?.status,
      desktopRecords: async () =>
        existsSync(CLAUDE_DESKTOP_SESSIONS)
          ? readClaudeDesktopRecords(CLAUDE_DESKTOP_SESSIONS, cache)
          : [],
      projectsDir: join(homedir(), '.claude', 'projects'),
      liveSessions: sharedLiveSessions(spawnProcess).fresh,
      liveSessionsListed: sharedLiveSessions(spawnProcess).listed,
      ownedSessions,
      machine: hostname(),
      spawn: spawnProcess,
      sessionInfo: (sessionId, dir) => getSessionInfo(sessionId, { dir }),
      unarchiveSession: (sessionId, dir) => unarchiveSession(sessionId, { dir }),
      searchChats: (text) => searchChats(text, ['claude']),
      desktopSessions: async () =>
        new Set(
          (existsSync(CLAUDE_DESKTOP_SESSIONS)
            ? await readClaudeDesktopRecords(CLAUDE_DESKTOP_SESSIONS, cache)
            : []
          ).flatMap((record) => record.cliSessionId ?? [])
        ),
    }),
  ];
}

function claudeDesktopAdapters(
  searchChats: (text: string, kinds: readonly WorkChatKind[]) => Promise<readonly WorkChatMatch[]>,
  prepareExecution: WorkExecutionPreparer,
  inbox: FamilyOperationContext['claudeInbox'],
  mods: FamilyOperationContext['claudeDesktopMods'],
  permissionMode: () => string,
  readInput: NonNullable<ClaudeDesktopAdapterDeps['readInput']>,
  readRecords: NonNullable<ClaudeDesktopAdapterDeps['readRecords']>,
  trustedWorker: NonNullable<ClaudeDesktopAdapterDeps['trustedWorker']>,
  startedIdentity: NonNullable<ClaudeDesktopAdapterDeps['startedIdentity']>,
  slotWorkers: NonNullable<ClaudeDesktopAdapterDeps['slotWorkers']>,
  usageLimited: DriverLimitRecorder,
  context: FamilyOperationContext
): WorkAdapter[] {
  const sessionsDir = CLAUDE_DESKTOP_SESSIONS;
  const shutdown = new AbortController();
  const { signal } = shutdown;
  const live = sharedLiveSessions(spawnProcess);
  const whileRunning =
    <Args extends unknown[], Value>(effect: (...args: Args) => Value) =>
    (...args: Args): Value => {
      signal.throwIfAborted();
      return effect(...args);
    };
  const deps: ClaudeDesktopAdapterDeps = {
    usageLimited,
    readInput,
    mods: mods?.ready,
    sessionsDir,
    readRecords,
    sendInbox: inbox && whileRunning(inbox.send),
    admitInbox: inbox?.admit,
    prepareExecution,
    projectsDir: join(homedir(), '.claude', 'projects'),
    machine: hostname(),
    liveSessions: whileRunning(live.fresh),
    liveSessionsListed: whileRunning(live.listed),
    liveSessionsCurrent: whileRunning(live.current),
    runningLink: whileRunning((session) =>
      readClaudeRunningLink(session, join(homedir(), '.claude', 'sessions'), spawnProcess)
    ),
    spawn: whileRunning(spawnProcess),
    folderExists: existsSync,
    makeFolder: (folder: string) => mkdirSync(folder),
    homeDir: homedir(),
    language: () => expectedReportLanguage(context.deps.db.getGlobalSettings().language),
    helperDir: join(getDataDir(), 'claude-desktop-helper'),
    createsHelpers: process.env.NODE_ENV !== 'test' || homedir() !== userInfo().homedir,
    gitCheckout: readGitCheckout,
    newId: () => crypto.randomUUID(),
    sleep: (ms) => delay(ms, undefined, { signal }),
    now: Date.now,
    searchChats: (text) => searchChats(text, ['claude']),
    permissionMode,
    trustedWorker,
    startedIdentity,
    processCap: Math.max(6, Math.floor(totalmem() / 3 / 1024 ** 3)),
    slotWorkers: whileRunning(slotWorkers),
    helperBlocked: async (id, detail, since) => {
      if (signal.aborted) return;
      await context.neoAttention?.({
        kind: 'worker.report',
        subject: { type: 'desktop-helper', id },
        since,
        facts: {
          kind: 'blocked',
          text: `Blocked: ${detail}`,
        },
      });
    },
    remoteControlChanged: (id, state) =>
      context.neoSessionLinkChanged?.({ adapter: 'claude-desktop', id }, state),
  };
  deps.startSession = createClaudeSessionStarter(deps);
  context.driverCleanup?.push(startStarterKeepalive(deps));
  context.driverCleanup?.push(startBackgroundIdleStop(deps));
  const adapter = createClaudeDesktopAdapter({
    ...deps,
    archiveInApp: (target, checkInput) => runClaudeHelperArchive(target, deps, checkInput),
    unarchiveInApp: (target) => runClaudeHelperUnarchive(target, deps),
  });
  return [
    withCheckedClaudeRemoteControl(adapter, deps, undefined, context.driverCleanup, shutdown),
  ];
}

function copilotAdapters(
  ownSessions: () => Promise<ReadonlySet<string>>,
  context: FamilyOperationContext,
  desktop: WorkAdapter,
  desktopOnline: () => boolean,
  readSession: (id: string) => WorkSessionFact | null
): WorkAdapter[] {
  if (!findExecutable(COPILOT_CLIENT.bin)) return [];
  const directory = copilotWorkerDirectory(context.deps.config.dbPath);
  const resolveCliPath = async (waitMs?: number) =>
    (await resolveCopilotRuntime(process.env, waitMs)).path;
  const discovery = createCopilotDiscovery({
    machine: hostname(),
    now: Date.now,
    listSessions: reuseCopilotSessionList(
      async () => listCopilotSessions(await resolveCliPath(PACKAGE_DOWNLOAD_WAIT_MS)),
      Date.now
    ),
    ownSessions: async () => {
      const ids = await ownSessions();
      return { has: (id: string) => ids.has(id) || copilotOwnsSession(directory, id) };
    },
    projectFolder: gitWorktreeProject,
    ...(existsSync(COPILOT_CLIENT.app.path) ? { link: COPILOT_CLIENT.app.link } : {}),
  });
  const adapter = createCopilotAdapter(discovery, {
    resolveCliPath,
    directory,
    projectFolder: gitWorktreeProject,
    gitCheckout: readGitCheckout,
    spawn: spawnProcess,
    worktreesDir: join(workerRoot(), 'copilot-worktrees'),
    machine: hostname(),
    env: process.env,
    homeDir: homedir(),
    folderExists: existsSync,
    makeFolder: (folder) => mkdirSync(folder),
    desktop,
    desktopOnline,
    saveSessions: (rows) =>
      context.deps.db.gateway.call(
        workSessionWrites,
        'saveSessions',
        workSessionRows(COPILOT_CLIENT.id, rows),
        Date.now()
      ),
    readSession,
  });
  context.driverCleanup?.push(() => adapter.close());
  return [adapter];
}

function codexDesktopAdapters(
  statePath: string | null,
  readSnapshot: (
    statePath: string,
    includeClosed: boolean,
    idPrefix?: string,
    fullTitles?: boolean,
    reconcileIndexed?: boolean
  ) => Promise<CodexSnapshot>,
  readApprovalReviews: FamilyOperationContext['deps']['db']['readCodexApprovalReviewsAsync'],
  readThread: FamilyOperationContext['deps']['db']['readCodexThreadAsync'],
  searchChats: (text: string, kinds: readonly WorkChatKind[]) => Promise<readonly WorkChatMatch[]>,
  prepareExecution: WorkExecutionPreparer,
  admitWork: FamilyOperationContext['deps']['admitCodexWork'],
  recoverAppServer: () => Promise<boolean>,
  syncSessions: () => void,
  startLiveRequests: (statePath: string) => CodexLiveRequests,
  queuedInputs: CodexDesktopAdapterDeps['queuedInputs']
): WorkAdapter[] {
  const codexHome = codexWorkerHome();
  if (!statePath) return [];
  return [
    createCodexDesktopAdapter({
      statePath,
      liveRequests: startLiveRequests(statePath),
      readSnapshot,
      readApprovalReviews: () => readApprovalReviews(statePath),
      readThread,
      desktopSocketPath: join(codexHome, 'ipc', 'ipc.sock'),
      prepareExecution,
      admitWork,
      worktreesDir: join(codexHome, 'worktrees'),
      machine: hostname(),
      now: Date.now,
      spawn: spawnProcess,
      appServer: async () =>
        syncOnCodexTurns(
          await connectRecoveredCodexAppServer(
            (signal) =>
              connectCodexAppServer(codexAppServerSocketPath(codexHome), undefined, { signal }),
            recoverAppServer
          ),
          syncSessions
        ),
      bootstrapServer: () => startCodexBootstrapServer(),
      prepareDesktopProject: ensureCodexDesktopProject,
      startDesktopTurn: (threadId, request) =>
        startCodexDesktopTurn(join(codexHome, 'ipc', 'ipc.sock'), spawnProcess, threadId, request),
      folderExists: existsSync,
      makeFolder: (folder: string) => mkdirSync(folder),
      homeDir: homedir(),
      gitCheckout: readGitCheckout,
      newId: () => crypto.randomUUID(),
      searchChats: (text) => searchChats(text, ['codex']),
      queuedInputs,
    }),
  ];
}

function startCodexLiveRequests(
  statePath: string,
  recoverAppServer: () => Promise<boolean>,
  readThread: FamilyOperationContext['deps']['db']['readCodexThreadAsync']
): CodexLiveRequests {
  const socketPath = codexAppServerSocketPath(codexWorkerHome());
  return createCodexLiveRequests({
    connect: (signal, onClose) =>
      connectRecoveredCodexAppServer(
        (bounded) => connectCodexAppServer(socketPath, undefined, { signal: bounded, onClose }),
        recoverAppServer,
        signal
      ),
    readOpenThread: async (threadId) => {
      const detail = await readThread(statePath, threadId);
      return detail ? readCodexOpenThread(threadId, detail.thread.rolloutPath) : null;
    },
  });
}

export function registerDriverOperations(context: FamilyOperationContext): OperationDefinition[] {
  const prepareExecution: WorkExecutionPreparer = (request, location) =>
    workStartPreparation.prepare(request, location, context.executionPreparations?.() ?? [], {
      run: async (command, directory) => {
        const process = spawnProcess([...command], {
          cwd: directory,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [code, stdout, stderr] = await Promise.all([
          process.exited,
          new Response(process.stdout).text(),
          new Response(process.stderr).text(),
        ]);
        return { code, stdout, stderr };
      },
    });
  const db = () => context.deps.db.getDatabase();
  const machine = hostname();
  const cursorPath =
    findExecutable('cursor-agent') ??
    findExecutable('cursor-agent', join(homedir(), '.local', 'bin'));
  const recentVectors = new Map<string, { at: number; semantic: ReturnType<typeof embedQuery> }>();
  const recentSearches = new Map<
    string,
    { at: number; chats: Promise<readonly WorkChatMatch[]> }
  >();
  const embedQuery = async (text: string) => {
    const embedder = context.deps.db.getEmbedder();
    const indexed = await context.deps.db.gateway.call(
      messageSearchVectorReads,
      'hasTurnVectors',
      embedder.model
    );
    if (!indexed) return undefined;
    const vector = await embedQueryOrNull(embedder, text);
    return vector ? { vector, model: embedder.model } : undefined;
  };
  const recent = <Value>(
    cache: Map<string, { at: number } & Value>,
    key: string,
    make: () => Value
  ): Value => {
    const now = Date.now();
    for (const [stale, entry] of cache) if (now - entry.at >= SEARCH_REUSE_MS) cache.delete(stale);
    const found = cache.get(key);
    if (found) return found;
    const made = make();
    cache.set(key, { ...made, at: now });
    return made;
  };
  const searchChats = (
    text: string,
    kinds: readonly WorkChatKind[]
  ): Promise<readonly WorkChatMatch[]> => {
    const key = `${kinds.join(',')}:${text}`;
    return recent<{ chats: Promise<readonly WorkChatMatch[]> }>(recentSearches, key, () => {
      const chats = recent(recentVectors, text, () => {
        const semantic = embedQuery(text);
        void semantic.catch(() => {
          if (recentVectors.get(text)?.semantic === semantic) recentVectors.delete(text);
        });
        return { semantic };
      }).semantic.then((vectors) =>
        context.deps.db.searchWorkChatsAsync(text, WORK_CHAT_LIMIT, vectors, kinds)
      );
      void chats.catch(() => {
        if (recentSearches.get(key)?.chats === chats) recentSearches.delete(key);
      });
      return { chats };
    }).chats;
  };
  const ownChats = (text: string) => searchChats(text, ['message', 'task']);
  const usageLimited: DriverLimitRecorder = (said) => health.usageLimited(said);
  const gate = (adapter: WorkAdapter) =>
    gateLimitedDriver(adapter, { read: () => health.read(), now: Date.now });
  const desktop = claudeDesktopAdapters(
    searchChats,
    prepareExecution,
    context.claudeInbox,
    context.claudeDesktopMods,
    () => neoWorkerPermissionMode(context.deps.db.getGlobalSettings().neo),
    (sessionId, marker) =>
      context.deps.db.gateway.call(readWorkInput, 'find', sessionId, {
        adapter: 'claude-code',
        marker,
      }),
    (sessionsDir) => context.deps.db.readClaudeRecordsAsync(sessionsDir),
    (id) =>
      context.deps.db.gateway.call(workStartedSessionReads, 'trustedWorker', {
        adapter: 'claude-desktop',
        id,
      }),
    (id) =>
      context.deps.db.gateway.call(workStartedSessionReads, 'startedIdentity', {
        adapter: 'claude-desktop',
        id,
      }),
    async () =>
      context.deps.db.gateway.call(workStartedSessionReads, 'slotWorkers', 'claude-desktop'),
    usageLimited,
    context
  );
  context.driverCleanup?.push(
    startCuChecker(() => context.deps.db.getGlobalSettings().codexCuAutoReap !== false)
  );
  const recoverCodexAppServer = async () => (await context.deps.codexSetup?.recover()) ?? false;
  let codexLive: CodexLiveRequests | undefined;
  const codexState = createCodexStateSource(homedir(), () => {
    const index = adapters.findIndex((adapter) => adapter.id === 'codex-desktop');
    if (index >= 0) adapters.splice(index, 1);
    void codexLive?.close();
    codexLive = undefined;
    adapters.push(...codex());
  });
  context.driverCleanup?.push(async () => {
    codexState.close();
    await codexLive?.close();
  });
  const codex = () =>
    codexDesktopAdapters(
      codexState.path(),
      (statePath, includeClosed, idPrefix, fullTitles, reconcileIndexed) =>
        context.deps.db.readCodexSnapshotAsync(
          statePath,
          includeClosed,
          idPrefix,
          fullTitles,
          reconcileIndexed
        ),
      (statePath) => context.deps.db.readCodexApprovalReviewsAsync(statePath),
      (statePath, id) => context.deps.db.readCodexThreadAsync(statePath, id),
      searchChats,
      prepareExecution,
      context.deps.admitCodexWork,
      recoverCodexAppServer,
      () => syncSessions('codex-desktop'),
      (statePath) =>
        (codexLive = startCodexLiveRequests(statePath, recoverCodexAppServer, (path, id) =>
          context.deps.db.readCodexThreadAsync(path, id)
        )),
      {
        read: (id, clientMessageIds) =>
          gatewayFor(db()).run(readQueuedDeliveries, {
            ref: { adapter: 'codex-desktop', id },
            clientMessageIds,
          }),
        drop: (id, { reason, detail, clientMessageId, notSent }) =>
          gatewayFor(db()).run(recordWorkDeliveryOutcome, {
            id,
            outcome: { failure: `${reason}: ${detail}`, reason, clientMessageId, notSent },
            now: Date.now(),
            replacesQueued: true,
          }),
      }
    ).map(gate);
  const copilotDesktopPath = copilotDesktopStatePath(homedir());
  const copilotLauncher = desktopAppLauncher(COPILOT_CLIENT.app.path);
  const copilotDesktopOnline = () => copilotDesktopControlAvailable(homedir());
  const copilotDesktop = createCopilotDesktopAdapter(
    (query, id) =>
      existsSync(copilotDesktopPath)
        ? context.deps.db.readCopilotDesktopAsync({ statePath: copilotDesktopPath, query, id })
        : Promise.resolve([]),
    machine,
    homedir(),
    copilotDesktopOnline,
    copilotLauncher
  );
  const copilotCli = copilotAdapters(
    () => context.deps.db.gateway.call(sessionNativeIdReads, 'acp'),
    context,
    copilotDesktop,
    copilotDesktopOnline,
    (id) => readWorkSession(db(), COPILOT_CLIENT.id, id) as WorkSessionFact | null
  );
  const copilot = () =>
    copilotCli.length
      ? copilotCli
      : copilotLauncher || existsSync(copilotDesktopPath)
        ? [copilotDesktop]
        : [];
  stopOrphanedSessions(context.deps.db.gateway, ['antigravity-cli', 'cursor-cli'], Date.now());
  const antigravityPath =
    findExecutable('agy') ?? findExecutable('agy', join(homedir(), '.local/bin'));
  const antigravityDesktopState = antigravityDesktopStatePath(homedir());

  const antigravityDesktop = createAntigravityDesktopDiscovery(
    async (query) =>
      (
        await context.deps.db.readAntigravityDesktopAsync({
          statePath: antigravityDesktopState,
          query,
        })
      ).sessions,
    machine,
    {
      homeDir: homedir(),
      available: () => antigravityDesktopControlAvailable(homedir()),
      launcher: desktopAppLauncher('/Applications/Antigravity.app'),
    }
  );
  const antigravity = antigravityPath
    ? createAntigravityAdapter(
        antigravityPath,
        machine,
        (adapter) => gatewayFor(db()).call(workStartedSessionReads, 'startedFolders', adapter),
        async () => {
          if (!existsSync(antigravityDesktopState)) return [];
          const catalog = await context.deps.db
            .readAntigravityDesktopAsync({ statePath: antigravityDesktopState })
            .catch(() => null);
          return catalog?.ids ?? [];
        },
        (read) => context.deps.db.readAntigravityStepsAsync(read),
        ownedSessionWriter(context.deps.db.gateway, 'antigravity-cli')
      )
    : null;
  if (antigravity) context.driverCleanup?.push(antigravity.close);
  const cursor = cursorPath
    ? createCursorDiscovery(
        cursorPath,
        homedir(),
        machine,
        (adapter) => gatewayFor(db()).call(workStartedSessionReads, 'startedFolders', adapter),
        (read) => context.deps.db.readCursorStoreAsync(read),
        ownedSessionWriter(context.deps.db.gateway, 'cursor-cli'),
        {
          read: () => readArchivedWorkSessionIds(db(), 'cursor-cli'),
          save: (session) =>
            context.deps.db.gateway.call(
              workSessionWrites,
              'setArchiveState',
              { adapter: 'cursor-cli', ...session },
              Date.now()
            ),
        }
      )
    : null;
  if (cursor) context.driverCleanup?.push(cursor.close);
  const cursorState = cursorDesktopStatePath(homedir());
  const cursorDesktop = createCursorDesktopDiscovery(
    (query) => context.deps.db.readCursorDesktopAsync({ statePath: cursorState, query }),
    machine,
    homedir()
  );
  const adapters = [
    createHyperneoAdapter({
      readTurnEnds: (sessionId, since) =>
        context.deps.db.readHyperneoTurnEndsAsync(sessionId, since),
      readTurnFacts: (sessionId, cursor, limit) =>
        context.deps.db.readHyperneoTurnFactsAsync(sessionId, cursor, limit),
      prepareExecution,
      db,
      machine,
      searchChats: ownChats,
      handoff: (sessionId, message, from, messageUuid, deliveryMode, once) =>
        handoffPromptToMailbox({
          to: renderAddress({ kind: 'session', sessionId }),
          message: {
            type: 'user',
            message: { role: 'user', content: message },
            parent_tool_use_id: null,
            ...(from !== 'chat' && { neoAttentionKind: WORK_HANDOFF_ATTENTION }),
          },
          origin: from,
          messageUuid,
          deliveryMode,
          once,
          jobQueue: context.deps.jobQueue,
        }),
      sessions: hyperneoSessionControl(context),
      neoFolder: async () =>
        (await context.deps.db.gateway.run(neoRootFolderRead, null)) ?? neoFolder(),
      folderExists: existsSync,
      makeFolder: (folder: string) => mkdirSync(folder),
      homeDir: homedir(),
    }),
    ...codex(),
    ...(antigravity ? [antigravity] : []),
    ...(cursor ? [cursor] : []),
    ...desktop.map(gate),
    ...claudeCodeAdapters(
      searchChats,
      () => context.deps.db.gateway.call(sessionNativeIdReads, 'claude'),
      context.claudeInbox,
      desktop[0],
      usageLimited
    ).map(gate),
  ];
  const currentAdapters = () => {
    codexState.check();
    return [
      adapters[0],
      ...(context.extensionAdapters?.({ searchChats: ownChats }) ?? []),
      ...adapters.slice(1),
      ...copilot(),
      ...(existsSync(antigravityDesktopState) ? [antigravityDesktop] : []),
      ...(existsSync(cursorState) ? [cursorDesktop] : []),
    ];
  };
  const folder = neoUserFolder(context.deps.config.workspaceRoot);
  context.workerNameSource?.(
    createWorkerNameSource(currentAdapters, { machine, folder, name: folder })
  );
  context.workAdapters?.(currentAdapters);
  const health = createDriverHealthRuntime(context, currentAdapters);
  const syncSessions = startWorkSessionSync(
    context.deps.db.gateway,
    context.deps.jobProcessor,
    currentAdapters
  );
  if (context.driverCleanup) {
    const stopClaudeSync = syncClaudeOnChange(
      syncSessions,
      join(homedir(), '.claude', 'sessions'),
      context.claudeDesktopMods
    );
    context.driverCleanup.push(async () => stopClaudeSync());
  }
  recordHyperneoSessionChanges(
    context.deps.reactiveDb,
    (sessionId) => {
      const row = readHyperneoSession(db(), sessionId);
      return row ? hyperneoSessionFact(row) : null;
    },
    (sessionId) => readWorkSession(db(), 'hyperneo', sessionId) as WorkSessionFact | null,
    ownedSessionWriter(context.deps.db.gateway, 'hyperneo')
  );
  context.driverCleanup?.push(
    startWorkActivityPublish(context.deps.reactiveDb, db, (event) =>
      context.deps.messageHub.event('work.activity', event, { channel: WORK_ACTIVITY_CHANNEL })
    )
  );
  const pendingReuseQuestions = new Map<string, Promise<void>>();
  const claudeUsage = createClaudeLoginUsage(claudeLoginUsageSource(CLAUDE_DESKTOP_SESSIONS));
  const codexUsage = createCodexLoginUsage(codexLoginUsageSource);
  const deps = {
    adapters: currentAdapters,
    availableModels: readAvailableModels,
    provider: (id: string) => getProviderRegistry().get(id),
    health: health.read,
    usage: async () => {
      const [claude, codex] = await Promise.all([claudeUsage(), codexUsage()]);
      return { ...claude, ...codex };
    },
    remote: remoteDaemons,
    daemonName: machine,
    syncSessions,
    qualifyReplyOrigin: (from: string) => qualifyRemoteOrigin(from, remoteDaemons.replyDaemonId),
    preparePlanCheck: (async (input, caller) => {
      const store = new NeoAskTodoRepository(db());
      const todo = input.todoId ? store.getCheckable(input.todoId) : null;
      if (!todo?.plan && !caller.planCheckAttempt) return { value: input };
      if (
        !todo ||
        caller.role !== 'neo' ||
        store.getMatter(todo.askId)?.sessionId !== caller.sessionId
      )
        return { reason: reject('todo_required', 'Choose an open plan on your ask.', true) };
      const facts = store.planFacts(todo);
      if (!facts.plan)
        return { reason: reject('todo_required', 'Choose an open plan on your ask.', true) };
      if (!facts.steps.length)
        return {
          reason: reject('todo_required', 'Add dependent steps before checking the plan.', true),
        };
      if (!facts.subject)
        return {
          reason: reject(
            'todo_required',
            'Wait for the current design revision before checking the plan.',
            true
          ),
        };
      const attempt = currentPlanAttempt(facts);
      if (
        caller.planCheckAttempt
          ? attempt?.id !== caller.planCheckAttempt || attempt.outcome !== null
          : facts.managed || recordedPlanAttempt(todo)
      )
        return { reason: reject('todo_required', 'The daemon owns the current plan check.', true) };
      const packFacts = await neoPackPlanFacts(todo, facts.steps, context.neoPacks());
      return {
        value: {
          ...input,
          message: neoPlanCheckBrief(
            todo,
            facts.steps,
            facts.subject.scope,
            input.message,
            packFacts,
            attempt && caller.sessionId ? { id: attempt.id, to: caller.sessionId } : undefined
          ),
          planStepIds: facts.steps.map((step) => step.id),
          planSubject: facts.subject,
        },
      };
    }) satisfies NonNullable<WorkVerbDeps['preparePlanCheck']>,
    startPlace: neoStartPlace({
      remote: remoteDaemons,
      db: db(),
      machine,
      workspaceRoot: context.deps.config.workspaceRoot,
      policy: createCodingStartPlacePolicy(db()),
    }),
    acceptedTodo: (todoId: string) => {
      const store = new NeoAskTodoRepository(db());
      const todo = store.getTodo(todoId);
      const ask = todo ? store.getMatter(todo.askId) : null;
      if (
        !todo ||
        !ask ||
        ask.status !== 'open' ||
        !['todo', 'doing', 'blocked'].includes(todo.state)
      )
        return false;
      const questions = store.listQuestions(ask.id);
      return (
        'value' in
        requireAcceptedAsk(
          ask,
          questions.find((question) => question.id === proposalQuestionId(ask.id)) ?? null,
          questions,
          store.listTodos(ask.id)
        )
      );
    },
    noticeReply: (ref: WorkRef, sessionId: string) => {
      const localSender = ref.adapter === 'hyperneo' ? ref.id : `${ref.adapter}:${ref.id}`;
      const messages = new NeoSessionMessageRepository(db());
      if (!ref.daemon) return messages.sentTo(localSender, sessionId);
      const sentFrom = (daemonId: string) =>
        messages.sentTo(
          renderRemoteAddress({ kind: 'remote-session', daemonId, sessionId: localSender }),
          sessionId
        );
      if (sentFrom(ref.daemon)) return true;
      const alternate = remoteDaemons.alternateSessionHost(ref.daemon);
      return alternate !== undefined && sentFrom(alternate);
    },
    isOpenTodo: (todoId: string, sessionId: string) => {
      const store = new NeoAskTodoRepository(db());
      const todo = store.getTodo(todoId);
      const ask = todo ? store.getMatter(todo.askId) : null;
      return (
        !!todo &&
        ['todo', 'doing', 'blocked'].includes(todo.state) &&
        ask?.status === 'open' &&
        ask.sessionId === sessionId
      );
    },
    todoWorker: {
      on: (todoId, ref) => new NeoTodoSessionRepository(db()).sendsNow(todoId, ref),
      runs: (todoId, ref) =>
        neoWorkerKey(new NeoTodoSessionRepository(db()).readRef(todoId)) === neoWorkerKey(ref),
      wait: (todoId, ref, message) =>
        new NeoTodoSessionRepository(db()).write('queueOn', todoId, ref, message, {
          requeueDoing: true,
        }),
    } satisfies WorkVerbDeps['todoWorker'],
    workInputs: {
      accept: (todoId, from, target, message, notice) =>
        new WorkDeliveryInputRepository(db()).accept(
          todoId,
          from,
          target,
          message,
          Date.now(),
          notice
        ),
      recordOutcome: (id, target, outcome) =>
        new WorkDeliveryInputRepository(db()).recordOutcome(
          id,
          readDriverOutcome(target, { kind: 'completed', value: outcome }),
          Date.now()
        ),
      recordFailure: (id, error) =>
        new WorkDeliveryInputRepository(db()).recordOutcome(
          id,
          { failure: String(error) },
          Date.now()
        ),
      retarget: (id, ref) => retargetDeliveryInput(db(), id, ref),
    } satisfies WorkVerbDeps['workInputs'],
    recordStarted: (
      ref: StartedWork,
      directory?: string,
      facts?: Parameters<NonNullable<WorkVerbDeps['recordStarted']>>[2]
    ) => gatewayFor(db()).call(workStartedSessionWrites, 'recordStarted', ref, directory, facts),
    freeWorkers: async (adapter: string, todoId?: string, sessionId?: string) =>
      new Map(
        await gatewayFor(db()).call(
          workStartedSessionReads,
          'reusableWorkers',
          adapter,
          todoId,
          sessionId
        )
      ),
    workerCheckout: (ref: WorkRef) =>
      gatewayFor(db()).call(workStartedSessionReads, 'workerCheckout', ref),
    startedIdentity: (ref: WorkRef) =>
      gatewayFor(db()).call(workStartedSessionReads, 'startedIdentity', ref),
    workerTemplate: (ref: WorkRef) =>
      ref.adapter === 'hyperneo' && !ref.daemon
        ? context.deps.sessionManager.getSessionFromDB(ref.id)?.metadata.workerTemplate
        : undefined,
    reusePolicy: async (
      adapter: string,
      todoId: string | undefined,
      caller: OperationCaller,
      daemon?: string
    ) => {
      const facts =
        todoId && caller.sessionId
          ? await gatewayFor(db()).call(
              neoMatterInputReads,
              'sessionReuseFacts',
              adapter,
              todoId,
              caller.sessionId,
              daemon
            )
          : null;
      const plan = planSessionReuse(facts);
      if (plan.ask) {
        const noteFailure = async (detail: unknown) => {
          log.warn('Session reuse question could not be opened', { todoId, detail });
          if (todoId)
            await context
              .neoAttention?.({
                kind: 'todo.unworked',
                subject: { type: 'todo', id: todoId },
                since: Date.now(),
                facts: {
                  reason: 'settings_question',
                  text: 'A settings question for this todo could not be opened; the work continues without it.',
                },
              })
              .catch((error) => log.warn('Settings question note pending', { todoId }, error));
        };
        const { prefix, ...question } = plan.ask;
        const ask = (pendingReuseQuestions.get(prefix) ?? Promise.resolve()).then(async () => {
          const existing = await gatewayFor(db()).call(
            neoMatterInputReads,
            'sessionReuseQuestionState',
            prefix
          );
          if (shouldOpenReuseQuestion(existing)) {
            const outcome = await invokeOperation(
              context.deps.sessionManager.getOperationRegistry(),
              'pack.preferences.ask',
              question,
              caller
            );
            if (outcome.kind !== 'completed' || !(outcome.value as { ok?: boolean })?.ok)
              await noteFailure(outcome);
          }
        });
        pendingReuseQuestions.set(prefix, ask);
        try {
          await ask;
        } catch (error) {
          await noteFailure(error);
        } finally {
          if (pendingReuseQuestions.get(prefix) === ask) pendingReuseQuestions.delete(prefix);
        }
      }
      return plan.policy;
    },
    warn: (message: string, error: unknown) => log.warn(message, error),
    markUnusable: (ref: StartedWork, reason: string) =>
      gatewayFor(db()).call(workStartedSessionWrites, 'markUnusable', ref, reason),
    roleContext: async (todoId: string | undefined, adapter: string, preparationPack?: string) => {
      const [todo, roles, preparations] = await Promise.all([
        todoId ? new NeoAskTodoRepository(db()).read('getTodo', todoId) : null,
        todoId ? gatewayFor(db()).call(workStartedSessionReads, 'todoRoles', todoId) : [],
        gatewayFor(db()).call(workStartedSessionReads, 'workerPreparations', adapter),
      ]);
      const pack = context.neoPacks().find((item) => item.id === todo?.check?.pack);
      return {
        roles,
        preparations,
        shares: pack?.roles ?? {},
        perRoundFields:
          context.neoPacks().find((item) => item.id === preparationPack)
            ?.preparationPerRoundFields ?? [],
      };
    },
    claimWorker: (
      ref: WorkRef,
      todoId?: string,
      role?: string,
      model?: string,
      effort?: string,
      shareWith?: readonly string[]
    ) =>
      new NeoTodoSessionRepository(db()).write(
        'claimWorker',
        ref,
        todoId ?? null,
        role,
        model,
        effort,
        shareWith
      ),
    unclaimWorker: (todoId: string, ref: WorkRef, role?: string) =>
      new NeoTodoSessionRepository(db()).write('unclaimWorker', todoId, ref, role),
    bindStartedTodo: (todoId: string, ref: WorkRef) =>
      new NeoTodoSessionRepository(db()).write('bindStarted', todoId, ref, Date.now()),
    recordWorkerReuse: (
      todoId: string,
      value: Parameters<NonNullable<WorkVerbDeps['recordWorkerReuse']>>[1]
    ) => new NeoTodoSessionRepository(db()).write('recordWorkerReuse', todoId, value),
    reportUncertain: async (report: WorkSendUncertainty) => {
      const message = uncertainHandoffMessage(
        report,
        new NeoRepository(db()).defaultBinding()?.sessionId
      );
      if (!message.ok) throw new Error(message.error);
      const outcome = await invokeOperation(
        context.deps.sessionManager.getOperationRegistry(),
        'message.send',
        message.input,
        { source: 'rpc' }
      );
      if (outcome.kind !== 'completed' || (outcome.value as { kind: string }).kind !== 'accepted')
        throw new Error(JSON.stringify(outcome));
    },
    namedFolder: {
      machine,
      homeDir: homedir(),
      isDirectory: (folder: string) => {
        try {
          return statSync(folder).isDirectory();
        } catch {
          return false;
        }
      },
    },
    ownPlaces: (caller: OperationCaller) => {
      const repo = new NeoRepository(db());
      const projectId = caller.sessionId
        ? repo.getBindingBySession(caller.sessionId)?.projectId
        : null;
      return new Set(
        projectId
          ? repo
              .workspaceAliases(projectId)
              .flatMap((alias) => (alias.startsWith('folder:') ? [alias.slice(7)] : []))
          : []
      );
    },
    mirrorProjects: async (groups: readonly PlaceGroup[]) => {
      if (await mirrorNeoWorkspaceProjectsAsync(context.deps.db, groups))
        context.deps.messageHub.event('neo.changed', {});
    },
  };
  const workerInputs = createWorkerInputDelivery(db(), deps, async (id, detail, from, notice) => {
    if (notice) {
      const told = await context.neoAttention?.(notice);
      if (!told || ('dropped' in told && ['no_session', 'target_gone'].includes(told.dropped)))
        throw new Error('No Neo session for the worker input report.');
      return;
    }
    const to = sessionSender(from) ?? new NeoRepository(db()).defaultBinding()?.sessionId;
    if (!to) throw new Error('No originating Neo for the worker input report.');
    const result = await invokeOperation(
      context.deps.sessionManager.getOperationRegistry(),
      'message.send',
      {
        to,
        kind: 'blocked',
        text: detail,
        idempotencyKey: `worker-input:${id}`,
      },
      { source: 'internal' }
    );
    if (result.kind !== 'completed' || (result.value as { kind?: string }).kind !== 'accepted')
      throw new Error('Worker input report was not accepted.');
  });
  registerWorkerInputDelivery(context.deps.jobProcessor, workerInputs);
  const readTurns = async (
    sessionId: string,
    around: string | undefined,
    before: number,
    after: number,
    cursor?: WorkTurnPage['nextCursor']
  ) => {
    const desktopHistory = [
      ...(existsSync(antigravityDesktopState) ? [antigravityDesktop] : []),
      ...(existsSync(cursorState) ? [cursorDesktop] : []),
    ];
    for (const adapter of [...adapters, ...copilot(), ...desktopHistory]) {
      const page = await adapter.readTurns?.(sessionId, around, before, after, cursor);
      if (page) return page;
    }
    return cursor?.copilot
      ? null
      : readWorkTurnPage(db(), sessionId, around, before, after, cursor);
  };
  const readBinding = (sessionId: string) => new NeoRepository(db()).getBindingBySession(sessionId);
  return [
    createFindWorkOperation(deps),
    createWorkActivityReadOperation(db),
    createUsageQueryOperation(db, currentAdapters),
    createWorkCleanupRuntime(context),
    health.operation,
    createClaudeDesktopLinkHoldOperation(context.deps.db.gateway),
    ...createWorkVerbOperations({ ...deps, queueInput: workerInputs.accept }),
    createWorkReconfigureOperation({
      db: context.deps.db,
      sessions: context.deps.sessionManager,
      readBinding,
    }),
    createPrepareSendOperation(
      () => new NeoTodoSessionRepository(db()),
      (id) => currentAdapters().find((adapter) => adapter.id === id)
    ),
    createWorkerReleaseOperation(
      () => new NeoTodoSessionRepository(db()),
      createOperationInvoker(() => context.deps.sessionManager.getOperationRegistry()),
      (id) => currentAdapters().find((adapter) => adapter.id === id)
    ),
    createNeoSessionArchiveOperation({
      ...deps,
      db: context.deps.db,
      freshAdapters: async () => {
        await codexState.refresh();
        return currentAdapters();
      },
    }),
    createNeoSessionUnarchiveOperation({ ...deps, readBinding }),
    ...createWorkerOwnershipBackfillOperations(context.deps.db),
    createReadWorkOperation({
      readTurns,
      readInput: async (sessionId, input) =>
        input.adapter === 'codex-desktop' ||
        input.adapter === 'claude-code' ||
        input.adapter === 'hyperneo'
          ? context.deps.db.gateway.call(readWorkInput, 'find', sessionId, {
              adapter: input.adapter,
              marker: input.marker,
            })
          : ([...adapters, ...copilot()]
              .find((adapter) => adapter.id === input.adapter)
              ?.readInput?.(sessionId, input.marker) ?? null),
      remote: remoteDaemons,
      daemonName: machine,
    }),
  ];
}
