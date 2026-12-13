import { canonicalThinkingLevel, requireThinking } from '../thinking-level-write.ts';
import type {
  CreateSessionRequest,
  GetSessionToolInventoryRequest,
  GetSessionToolInventoryResponse,
  HyperNeoActionMessage,
  ImageContent,
  ListRuntimeMcpServersRequest,
  ListRuntimeMcpServersResponse,
  MessageDeliveryMode,
  MessageHub,
  MessageImage,
  ModelInfo,
  RuntimeMcpServerEntry,
  Session,
  SessionMetadata,
  UpdateSessionRequest,
} from '@hyperneo/shared';
import {
  composeDraftWhole,
  generateUUID,
  matchesDraftOrComposition,
  readThinkingLevel,
} from '@hyperneo/shared';
import { isSDKUserMessage } from '@hyperneo/shared/sdk/type-guards';
import { sessionListReads } from '../../storage/repositories/session-list-read.ts';
import { activatePrompts, retryPrompt } from '../agent/message-delivery-outbox.ts';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import { Logger } from '../logger.ts';
import {
  hasRefreshBeenAttemptedFor,
  isCuratedOutModel,
  markRefreshAttemptedFor,
} from '../model-service.js';
import { neoCoordinatorBinding } from '../neo/session-policy.ts';
import { getProviderRegistry, inferProviderForModel } from '../providers/registry.js';
import {
  type CloneCascadeDependencies,
  isCloneChoice,
  type ResolveClones,
} from '../session/clone-cascade.ts';
import { setSessionThinkingLevel } from '../session/runtime-settings-operations.ts';
import { liveDesktopModelSources, seesScreenshots } from '../session/desktop-model-chain.ts';
import {
  admitCreateSessionIdentity,
  admitUpdateSessionConfig,
} from '../session/create-session-config.ts';
import {
  codexSessionRefusal,
  engineForProvider,
  oxapModelSwitchRefusal,
} from '../agent/session-engine.ts';
import { isOxapHarness } from '@hyperneo/shared/types/oxap-harnesses';
import { validateImageSizes } from '../session/message-persistence.ts';
import type { StagedImages } from './attachment-upload-route.ts';
import {
  hasRuntimeWorkerOperations,
  isWorkflowSubSessionIdentity,
} from '../session/sub-session-identity.ts';
import type { Space } from '@hyperneo/shared';
import type { SessionManager } from '../session-manager.ts';
import type { EnsureSessionOutcome, SessionTarget } from '../session-resolution/target.ts';
import type { SessionToolPreferenceWriter } from '../tools/write-session-tool-preferences.ts';

const log = new Logger('session-handlers');

const STRANDED_PROBE_TIMEOUT_MS = 3000;

const VOICE_APPEND_LOG_TTL_MS = 24 * 60 * 60 * 1000 + 5 * 60 * 1000;

function raceWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function detectStrandedProviders(
  cachedModels: ModelInfo[],
  probeTimeoutMs: number = STRANDED_PROBE_TIMEOUT_MS
): Promise<string[]> {
  const cachedProviders = new Set(
    cachedModels.map((m) => m.provider).filter((p): p is string => !!p)
  );
  const registry = getProviderRegistry();
  const toProbe = registry
    .getAll()
    .filter(
      (provider) =>
        !cachedProviders.has(provider.id) &&
        registry.getCuratedModels(provider.id)?.length !== 0 &&
        !hasRefreshBeenAttemptedFor(provider.id)
    );
  if (toProbe.length === 0) return [];
  markRefreshAttemptedFor(toProbe.map((p) => p.id));
  const stranded: string[] = [];
  await Promise.all(
    toProbe.map(async (provider) => {
      try {
        const available = await raceWithTimeout(
          Promise.resolve(provider.isAvailable()),
          probeTimeoutMs
        );
        if (available === true) stranded.push(provider.id);
      } catch {}
    })
  );
  return stranded;
}

export interface SessionSpaceMembership {
  removeSession(spaceId: string, sessionId: string): Promise<Space>;
}

export interface SessionHandlerDeps {
  writeToolPreferences?: SessionToolPreferenceWriter;
  ensureSession(target: SessionTarget): Promise<EnsureSessionOutcome>;
  resolveClones?: ResolveClones;
  listClones?: (parentId: string) => Session[];
  primaryAgentFor?: (sessionId: string) => { id: string; displayName: string } | null;
  runsGoal?: (sessionId: string) => boolean;
  stagedImages?: StagedImages;
  adoptNeoPick?: (sessionId: string, pick?: { model: string; provider: string }) => Promise<void>;
}

function goalSessionRefusal(
  deps: SessionHandlerDeps | undefined,
  session: { id: string; title?: string } | null
): { success: false; reason: 'owns_goals'; clones: { id: string; title: string }[] } | null {
  return session && deps?.runsGoal?.(session.id)
    ? {
        success: false,
        reason: 'owns_goals',
        clones: [{ id: session.id, title: session.title ?? '' }],
      }
    : null;
}

function agentPrimarySessionRefusal(
  deps: SessionHandlerDeps | undefined,
  sessionId: string
): { success: false; reason: 'agent_primary_session'; agentId: string; agentName: string } | null {
  const agent = deps?.primaryAgentFor?.(sessionId);
  return agent
    ? {
        success: false,
        reason: 'agent_primary_session',
        agentId: agent.id,
        agentName: agent.displayName,
      }
    : null;
}

export function createCloneLifecycleEffects(
  sessionManager: Pick<SessionManager, 'archiveSessionResources' | 'deleteSessionResources'>,
  spaceManager: SessionSpaceMembership | undefined,
  internalEventBus: Pick<InternalEventBus<DaemonInternalEventMap>, 'publish'>,
  getSession: (sessionId: string) => Session | null
): Pick<CloneCascadeDependencies, 'archiveChild' | 'deleteChild'> {
  const evict = async (sessionId: string, spaceId: string | undefined) => {
    if (!spaceId || !spaceManager) return;
    try {
      const space = await spaceManager.removeSession(spaceId, sessionId);
      await internalEventBus.publish('space.updated', { sessionId: 'global', spaceId, space });
    } catch {}
  };
  return {
    archiveChild: async (sessionId) => {
      const spaceId = getSession(sessionId)?.context?.spaceId;
      await sessionManager.archiveSessionResources(sessionId, 'ui_session_archive');
      await evict(sessionId, spaceId);
    },
    deleteChild: async (sessionId) => {
      const spaceId = getSession(sessionId)?.context?.spaceId;
      await sessionManager.deleteSessionResources(sessionId, 'ui_session_delete');
      await evict(sessionId, spaceId);
    },
  };
}

export function setupSessionHandlers(
  messageHub: MessageHub,
  sessionManager: SessionManager,
  internalEventBus: InternalEventBus<DaemonInternalEventMap>,
  spaceManager?: SessionSpaceMembership,
  _unused?: unknown,
  deps?: SessionHandlerDeps
): void {
  const database = () => sessionManager.getDatabase();
  const adoptNeoPick = (sessionId: string, pick?: { model: string; provider: string }) =>
    deps?.adoptNeoPick?.(sessionId, pick).catch((error) => {
      log.warn("Neo's preference was not saved", error);
    });
  messageHub.onRequest('session.create', async (data) => {
    const req = data as CreateSessionRequest & { spaceId?: unknown };
    if (req.spaceId !== undefined) {
      throw new Error(
        'Sessions are no longer created inside a Space; talk to one of its agents instead'
      );
    }
    if (
      req.worktreeMode !== undefined &&
      req.worktreeMode !== 'worktree' &&
      req.worktreeMode !== 'direct'
    ) {
      throw new Error(
        `Invalid worktreeMode: ${String(req.worktreeMode)}. Must be 'worktree' or 'direct'`
      );
    }
    const { getAvailableModels } = await import('../model-service.js');
    const identity = admitCreateSessionIdentity(req, getAvailableModels('global'));
    if ('reason' in identity) throw new Error(identity.reason);

    const sessionId = await sessionManager.createSession({
      workspacePath: req.workspacePath,
      initialTools: req.initialTools,
      config: identity.value,
      harness: req.harness,
      worktreeBaseBranch: req.worktreeBaseBranch,
      worktreeMode: req.worktreeMode,
      title: req.title,
      createdBy: req.createdBy ?? 'human',
    });

    const agentSession = sessionManager.getSession(sessionId);
    const session = agentSession?.getSessionData();

    if (session) {
      internalEventBus.publish('session.created', { sessionId, session }).catch(() => {});
    }

    return { sessionId, session };
  });

  messageHub.onRequest('session.getToolInventory', async (data) => {
    const { sessionId } = data as GetSessionToolInventoryRequest;
    if (!sessionId) throw new Error('sessionId is required');
    const agentSession = await sessionManager.getSessionAsync(
      sessionId,
      { startQuery: false },
      false
    );
    if (!agentSession) throw new Error(`Session not found: ${sessionId}`);
    return (await agentSession.getToolInventory()) satisfies GetSessionToolInventoryResponse;
  });

  messageHub.onRequest('session.listRuntimeMcpServers', async (data) => {
    const { sessionId } = data as ListRuntimeMcpServersRequest;
    const agentSession = await sessionManager.getSessionAsync(
      sessionId,
      {
        startQuery: false,
      },
      false
    );
    if (!agentSession) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const mcpServers = agentSession.getSessionData().config?.mcpServers;
    const servers: RuntimeMcpServerEntry[] = [];
    if (mcpServers) {
      for (const [name, config] of Object.entries(mcpServers)) {
        if ((config as { type?: string } | undefined)?.type === 'sdk') {
          servers.push({ name });
        }
      }
    }

    return { servers } satisfies ListRuntimeMcpServersResponse;
  });

  messageHub.onRequest('session.setWorktreeMode', async (data) => {
    const { sessionId, mode } = data as { sessionId: string; mode: 'worktree' | 'direct' };

    if (!sessionId || !mode) {
      throw new Error('Missing required fields: sessionId and mode');
    }

    if (mode !== 'worktree' && mode !== 'direct') {
      throw new Error(`Invalid mode: ${mode}. Must be 'worktree' or 'direct'`);
    }

    const sessionLifecycle = sessionManager.getSessionLifecycle();

    const updatedSession = await sessionLifecycle.completeWorktreeChoice(sessionId, mode);

    return { success: true, session: updatedSession };
  });

  messageHub.onRequest('session.setWorkspace', async (data) => {
    const { sessionId, workspacePath, worktreeMode } = data as {
      sessionId: string;
      workspacePath: string;
      worktreeMode: 'worktree' | 'direct';
    };

    if (!sessionId || !workspacePath || !worktreeMode) {
      throw new Error('Missing required fields: sessionId, workspacePath, and worktreeMode');
    }

    if (worktreeMode !== 'worktree' && worktreeMode !== 'direct') {
      throw new Error(`Invalid worktreeMode: ${worktreeMode}. Must be 'worktree' or 'direct'`);
    }

    const sessionLifecycle = sessionManager.getSessionLifecycle();
    const updatedSession = await sessionLifecycle.setWorkspace(
      sessionId,
      workspacePath,
      worktreeMode
    );

    return { success: true, session: updatedSession };
  });

  messageHub.onRequest(
    'session.list',
    async (data: { status?: string; includeArchived?: boolean } | undefined) => {
      const sessions = await sessionManager
        .getDatabase()
        .gateway.call(sessionListReads, 'listSessions', {
          status: data?.status,
          includeArchived: data?.includeArchived,
        });
      return { sessions };
    }
  );

  messageHub.onRequest('session.get', async (data) => {
    const { sessionId: targetSessionId } = data as { sessionId: string };
    const agentSession = await sessionManager.getSessionForControl(targetSessionId);

    if (!agentSession) {
      throw new Error('Session not found');
    }

    let session: Session = {
      ...agentSession.getSessionData(),
      processingState: JSON.stringify(agentSession.getProcessingState()),
    };
    const voicePending = session.metadata?.inputDraftVoicePending;
    if (voicePending && voicePending.trim()) {
      const draft = session.metadata?.inputDraft ?? '';
      const composed = composeDraftWhole(draft, voicePending);
      if (composed !== null && session.metadata) {
        session = { ...session, metadata: { ...session.metadata, inputDraft: composed } };
      }
    }

    return {
      session,
      activeTools: [],
      context: {
        files: [],
        workingDirectory: session.worktree?.worktreePath ?? session.workspacePath ?? null,
      },
    };
  });

  messageHub.onRequest('session.update', async (data, _ctx) => {
    const { sessionId: targetSessionId, ...updates } = data as UpdateSessionRequest & {
      sessionId: string;
    };

    const metadata = updates.metadata as Partial<SessionMetadata> | undefined;
    if (metadata?.pendingModelSwitch)
      metadata.pendingModelSwitch = canonicalThinkingLevel(metadata.pendingModelSwitch);
    const draftWrite = metadata?.inputDraft;
    if (draftWrite !== undefined) {
      const existing = sessionManager.getSessionFromDB(targetSessionId);
      const meta = existing?.metadata;
      const pending = meta?.inputDraftVoicePending;
      const pendingStaged = !!pending && pending.trim() !== '';
      const written = draftWrite ?? '';
      if (pendingStaged && written.trim() !== '' && written.includes(pending.trim())) {
        (updates.metadata as Partial<SessionMetadata>).inputDraftVoicePending = null;
      }
    }

    const agentSessionForUpdate = sessionManager.getSession(targetSessionId);

    const existing = updates.config
      ? (agentSessionForUpdate?.getSessionData() ??
        sessionManager.getSessionFromDB(targetSessionId))
      : undefined;
    const existingConfig = existing?.config;
    const currentSelection =
      updates.config?.toolSelection === undefined ? undefined : existingConfig?.toolSelection;
    const configUpdate = admitUpdateSessionConfig(
      updates.config,
      currentSelection,
      existingConfig,
      (provider) =>
        engineForProvider(provider, () => database().providers.getProviderByProviderId(provider))
    );
    if (existing) {
      const locked = oxapModelSwitchRefusal(
        existing.config,
        existing.sdkSessionId,
        updates.config?.model,
        updates.config?.thinkingLevel
      );
      if (locked) throw new Error(locked);
    }
    if (configUpdate) {
      updates.config = configUpdate;
    }
    if (configUpdate && (configUpdate.model !== undefined || configUpdate.provider !== undefined)) {
      const currentModel = existingConfig?.model;
      const currentProvider =
        existingConfig?.provider ??
        (currentModel ? inferProviderForModel(currentModel) : undefined);
      const effectiveModel = configUpdate.model ?? currentModel;
      const providerId =
        configUpdate.provider ??
        existingConfig?.provider ??
        (effectiveModel ? inferProviderForModel(effectiveModel) : undefined);
      const rewritesOwnPair =
        existingConfig !== undefined &&
        effectiveModel === currentModel &&
        providerId === currentProvider;
      if (
        providerId &&
        effectiveModel &&
        !rewritesOwnPair &&
        isCuratedOutModel(effectiveModel, providerId)
      ) {
        throw new Error(
          `Model '${effectiveModel}' is curated out for provider '${providerId}' and cannot be set on a session`
        );
      }
    }

    if (updates.config && Object.hasOwn(updates.config, 'tools')) {
      if (!deps?.writeToolPreferences) throw new Error('Tool preference writer unavailable');
      const tools = updates.config.tools ?? {};
      const result = await deps.writeToolPreferences(
        targetSessionId,
        { kind: 'skills', disabledSkills: tools.disabledSkills ?? [] },
        tools
      );
      if (!result.ok) throw new Error(result.reason);
      delete updates.config.tools;
    }
    await sessionManager.updateSession(targetSessionId, updates as Partial<Session>);

    return { success: true };
  });

  messageHub.onRequest('session.appendVoiceDraft', async (data, _ctx) => {
    const { sessionId, text, dedupId } = data as {
      sessionId: string;
      text: string;
      dedupId?: string;
    };
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new Error('Text to append is required');
    }
    if (dedupId !== undefined && typeof dedupId !== 'string') {
      throw new Error('dedupId must be a string when provided');
    }
    const session = sessionManager.getSessionFromDB(sessionId);
    if (!session) throw new Error('Session not found');
    const metadata = session.metadata ?? {};
    const appendLogTtlCutoff = Date.now() - VOICE_APPEND_LOG_TTL_MS;
    const processedLog = (metadata.inputDraftVoiceAppendLog ?? []).filter(
      (entry) =>
        typeof entry?.id === 'string' &&
        typeof entry?.ts === 'number' &&
        entry.ts > appendLogTtlCutoff
    );
    if (dedupId && processedLog.some((entry) => entry.id === dedupId)) {
      return { success: true, deduped: true };
    }
    const existingPending = (metadata.inputDraftVoicePending ?? '').trim();
    const stagedText = text.trim();
    const pending = composeDraftWhole(existingPending, stagedText);
    if (pending === null) throw new Error('Pending voice draft is at the character limit');
    const metadataUpdate: Partial<SessionMetadata> = { inputDraftVoicePending: pending };
    if (dedupId) {
      metadataUpdate.inputDraftVoiceAppendLog = [...processedLog, { id: dedupId, ts: Date.now() }];
    }
    const updates: UpdateSessionRequest = { metadata: metadataUpdate };
    await sessionManager.updateSession(sessionId, updates as Partial<Session>);
    messageHub.event('session.voiceLanded', { sessionId }, { channel: `session:${sessionId}` });
    return { success: true };
  });

  messageHub.onRequest('session.clearInputDraftIf', async (data, _ctx) => {
    const { sessionId, expected } = data as { sessionId: string; expected: string };
    if (typeof expected !== 'string') throw new Error('Expected draft value is required');
    const session = sessionManager.getSessionFromDB(sessionId);
    if (!session) throw new Error('Session not found');
    const draft = session.metadata?.inputDraft ?? '';
    const pending = session.metadata?.inputDraftVoicePending ?? '';
    const match = matchesDraftOrComposition(draft, pending, expected);
    if (!match) {
      return { cleared: false };
    }
    const updates: UpdateSessionRequest = {
      metadata: {
        inputDraft: null,
        ...(match === 'composition' ? { inputDraftVoicePending: null } : {}),
      },
    };
    await sessionManager.updateSession(sessionId, updates as Partial<Session>);
    return { cleared: true };
  });

  messageHub.onRequest('session.delete', async (data, _ctx) => {
    const { sessionId: targetSessionId, children } = data as {
      sessionId: string;
      children?: unknown;
    };
    const owned = agentPrimarySessionRefusal(deps, targetSessionId);
    if (owned) return owned;
    const runsGoal =
      deps?.runsGoal && goalSessionRefusal(deps, sessionManager.getSessionFromDB(targetSessionId));
    if (runsGoal) return runsGoal;
    const clones = await deps?.resolveClones?.(
      targetSessionId,
      isCloneChoice(children) ? children : undefined,
      'delete'
    );
    if (clones) return { success: false, ...clones };

    const agentSessionForDelete = sessionManager.getSession(targetSessionId);
    const contextForDelete = agentSessionForDelete?.getSessionData().context;
    const spaceIdForDelete = contextForDelete?.spaceId;

    await sessionManager.deleteSessionResources(targetSessionId, 'ui_session_delete');

    if (spaceIdForDelete && spaceManager) {
      try {
        const updatedSpace = await spaceManager.removeSession(spaceIdForDelete, targetSessionId);
        internalEventBus
          .publish('space.updated', {
            sessionId: 'global',
            spaceId: spaceIdForDelete,
            space: updatedSpace,
          })
          .catch(() => {});
      } catch {}
    }

    return { success: true };
  });

  messageHub.onRequest('session.archive', async (data, _ctx) => {
    const {
      sessionId: targetSessionId,
      confirmed = false,
      children,
    } = data as {
      sessionId: string;
      confirmed?: boolean;
      children?: unknown;
    };

    const session = sessionManager.getSessionFromDB(targetSessionId);
    if (!session) {
      throw new Error('Session not found');
    }
    const owned = agentPrimarySessionRefusal(deps, targetSessionId);
    if (owned) return owned;
    const runsGoal = goalSessionRefusal(deps, session);
    if (runsGoal) return runsGoal;

    const spaceIdForArchive = session.context?.spaceId;
    const descendants = (parentId: string): Session[] =>
      (deps?.listClones?.(parentId) ?? []).flatMap((clone) => [clone, ...descendants(clone.id)]);
    const worktrees = [session, ...(children === 'cascade' ? descendants(targetSessionId) : [])]
      .map((candidate) => candidate.worktree)
      .filter((worktree): worktree is NonNullable<Session['worktree']> => !!worktree);
    if (worktrees.length > 0) {
      const { WorktreeManager } = await import('../worktree-manager.ts');
      const worktreeManager = new WorktreeManager();
      const alsoDeleting = worktrees.map((worktree) => worktree.branch);
      for (const worktree of worktrees) {
        const commitStatus = await worktreeManager.getCommitsAhead(worktree, undefined, {
          alsoDeleting,
        });
        if (!confirmed && commitStatus.hasCommitsAhead) {
          return {
            success: false,
            requiresConfirmation: true,
            commitStatus,
          };
        }
      }
    }

    const clones = await deps?.resolveClones?.(
      targetSessionId,
      isCloneChoice(children) ? children : undefined,
      'archive'
    );
    if (clones) return { success: false, ...clones };

    let worktree: Awaited<ReturnType<typeof sessionManager.archiveSessionResources>>;
    try {
      worktree =
        session.status === 'archived'
          ? await sessionManager.cleanupArchivedWorktree(targetSessionId)
          : await sessionManager.archiveSessionResources(targetSessionId, 'ui_session_archive');
    } catch (error) {
      throw new Error(
        `Failed to archive: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    if (spaceIdForArchive && spaceManager) {
      try {
        const updatedSpace = await spaceManager.removeSession(spaceIdForArchive, targetSessionId);
        internalEventBus
          .publish('space.updated', {
            sessionId: 'global',
            spaceId: spaceIdForArchive,
            space: updatedSpace,
          })
          .catch(() => {});
      } catch {}
    }

    return {
      success: true,
      requiresConfirmation: false,
      ...(worktree ? { worktree, commitsRemoved: 0 } : {}),
    };
  });

  messageHub.onRequest('message.send', async (data) => {
    const {
      sessionId: targetSessionId,
      content,
      images,
      deliveryMode = 'immediate',
    } = data as {
      sessionId: string;
      content: string;
      images?: Array<MessageImage | ImageContent>;
      deliveryMode?: MessageDeliveryMode;
    };

    if (deliveryMode !== 'immediate' && deliveryMode !== 'defer') {
      throw new Error('Invalid deliveryMode');
    }

    const outcome = await deps?.ensureSession({ kind: 'session', sessionId: targetSessionId });
    if (outcome?.kind !== 'resolved') {
      throw new Error('Session not found');
    }

    const staged = images && deps?.stagedImages ? await deps.stagedImages(images) : null;
    if (staged && 'reason' in staged) throw new Error(staged.reason);
    const resolvedImages = staged?.value ?? images;
    if (resolvedImages && resolvedImages.length > 0) {
      validateImageSizes(resolvedImages);
    }

    const messageId = generateUUID();

    await sessionManager.sendUserMessage({
      sessionId: outcome.sessionId,
      messageId,
      content,
      images: resolvedImages,
      deliveryMode,
    });

    return { messageId };
  });

  messageHub.onRequest('client.interrupt', async (data) => {
    const { sessionId: targetSessionId } = data as { sessionId: string };

    if (!sessionManager.getCachedSession(targetSessionId)) {
      throw new Error('Session not found');
    }

    internalEventBus
      .publish('agent.interruptRequest', { sessionId: targetSessionId })
      .catch((error) => {
        log.warn(`Failed to emit agent.interruptRequest for session ${targetSessionId}:`, error);
      });

    return { accepted: true };
  });

  messageHub.onRequest('session.model.get', async (data) => {
    const { sessionId: targetSessionId } = data as { sessionId: string };

    const agentSession = await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }

    const rawModelId = agentSession.getCurrentModel().id;
    const sessionProvider = agentSession.getSessionData().config.provider;

    if (!sessionProvider) {
      throw new Error('Session has no provider configured');
    }

    const { getSessionContextModelInfo } = await import('../model-service.js');
    const modelInfo = await getSessionContextModelInfo(agentSession.getSessionData());

    return {
      currentModel: modelInfo?.id ?? rawModelId,
      currentProvider: sessionProvider,
      modelInfo,
    };
  });

  messageHub.onRequest('session.model.switch', async (data) => {
    const {
      sessionId: targetSessionId,
      model,
      provider,
    } = data as {
      sessionId: string;
      model: string;
      provider?: string;
    };

    if (!provider) {
      throw new Error('Missing required field: provider');
    }

    const agentSession = await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }

    const queued = agentSession.getSessionData().metadata?.pendingModelSwitch?.thinkingLevel;
    const result = await agentSession.requestModelSwitch(model, provider, undefined, queued);
    if (result.success) await adoptNeoPick(targetSessionId, { model, provider });
    return result;
  });

  messageHub.onRequest('session.model.cancelPending', async (data) => {
    const { sessionId: targetSessionId } = data as { sessionId: string };
    const agentSession = await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }
    return agentSession.cancelPendingModelSwitch();
  });

  messageHub.onRequest('session.coordinator.switch', async (data) => {
    const { sessionId: targetSessionId, coordinatorMode } = data as {
      sessionId: string;
      coordinatorMode: boolean;
    };

    const agentSession = await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }

    const session = agentSession.getSessionData();
    const previousMode = session.config.coordinatorMode ?? false;
    const refusal =
      isOxapHarness(session.config.harness) &&
      codexSessionRefusal({ coordinatorMode }, false, false);
    if (refusal) return { success: false, coordinatorMode: previousMode, error: refusal };

    if (previousMode === coordinatorMode) {
      return { success: true, coordinatorMode };
    }

    await sessionManager.updateSession(targetSessionId, {
      config: { ...session.config, coordinatorMode },
    });

    const result = agentSession.isQueryActiveOrStarting()
      ? await agentSession.resetQuery({ restartQuery: true })
      : { success: true as const };

    return { success: result.success, coordinatorMode, error: result.error };
  });

  messageHub.onRequest('session.sandbox.switch', async (data) => {
    const { sessionId: targetSessionId, sandboxEnabled } = data as {
      sessionId: string;
      sandboxEnabled: boolean;
    };

    const agentSession = await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }

    const db = sessionManager.getDatabase();
    if (neoCoordinatorBinding(db, targetSessionId))
      return {
        success: false,
        sandboxEnabled: false,
        error: 'Neo runs without its own OS sandbox; the sandbox toggle does not apply.',
      };

    const session = agentSession.getSessionData();
    const previousMode = session.config.sandbox?.enabled ?? false;

    if (previousMode === sandboxEnabled) {
      return { success: true, sandboxEnabled };
    }

    const updatedSandbox = {
      ...(session.config.sandbox ?? db.getGlobalSettings().sandbox),
      enabled: sandboxEnabled,
    };
    if (isOxapHarness(session.config.harness)) {
      const refusal = codexSessionRefusal({ sandbox: updatedSandbox }, false, false);
      if (refusal) return { success: false, sandboxEnabled: previousMode, error: refusal };
    }

    await sessionManager.updateSession(targetSessionId, {
      config: { ...session.config, sandbox: updatedSandbox },
    });

    const result = agentSession.isQueryActiveOrStarting()
      ? await agentSession.resetQuery({ restartQuery: true })
      : { success: true as const };

    return { success: result.success, sandboxEnabled, error: result.error };
  });

  messageHub.onRequest('session.thinking.set', async (data) => {
    const { sessionId: targetSessionId, level } = data as {
      sessionId: string;
      level: string;
    };

    const agentSession = await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }

    const result = await setSessionThinkingLevel(
      sessionManager,
      agentSession,
      requireThinking(level),
      level
    );
    if (!result.success) throw new Error(result.error);
    await adoptNeoPick(targetSessionId);
    return result;
  });

  messageHub.onRequest('session.thinking.get', async (data) => {
    const { sessionId: targetSessionId } = data as { sessionId: string };

    const agentSession = await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }

    const thinkingLevel = readThinkingLevel(agentSession.getSessionData().config.thinkingLevel);
    return { thinkingLevel };
  });

  messageHub.onRequest('models.list', async (data) => {
    try {
      const {
        getAvailableModels,
        getModelsCache,
        getRefreshPreviewModels,
        refreshModels,
        waitForRefreshPreview,
      } = await import('../model-service.js');

      const params = data as {
        forceRefresh?: boolean;
        useCache?: boolean;
      };
      const forceRefresh = params?.forceRefresh ?? params?.useCache === false;
      let didRefresh = forceRefresh;

      if (forceRefresh) {
        await refreshModels(undefined, { forceRemote: true, allowPartial: true });
      }

      let availableModels = getAvailableModels('global');
      const cachePopulated = getModelsCache().has('global');
      let preview = false;

      if (!forceRefresh && availableModels.length === 0 && !cachePopulated) {
        const refreshing = refreshModels();
        const first = getRefreshPreviewModels().length
          ? 'preview'
          : await Promise.race([
              refreshing.then(() => 'done' as const),
              waitForRefreshPreview().then(() => 'preview' as const),
            ]);
        availableModels = getAvailableModels('global');
        if (first === 'preview' && !getModelsCache().has('global')) {
          availableModels = getRefreshPreviewModels();
          preview = availableModels.length > 0;
          if (preview)
            void refreshing
              .then(() =>
                internalEventBus.publishAsync('providers.changed', { sessionId: 'global' })
              )
              .catch(() => {});
          else {
            await refreshing;
            availableModels = getAvailableModels('global');
          }
        }
        didRefresh = true;
      }

      if (!forceRefresh && !preview && (availableModels.length > 0 || cachePopulated)) {
        const stranded = await detectStrandedProviders(availableModels);
        if (stranded.length > 0) {
          const providersBefore = new Set(
            availableModels.map((m) => m.provider).filter((p): p is string => !!p)
          );
          await refreshModels();
          availableModels = getAvailableModels('global');
          didRefresh = true;
          const recovered = availableModels.some(
            (m) => !!m.provider && !providersBefore.has(m.provider)
          );
          if (recovered) {
            internalEventBus.publishAsync('providers.changed', { sessionId: 'global' });
          }
        }
      }

      const { getAllProviderFailures } = await import('../providers/provider-failure-store.js');
      const failures = getAllProviderFailures().filter((failure) =>
        getProviderRegistry().has(failure.providerId)
      );
      const unavailable = new Set(failures.map((failure) => failure.providerId));
      const db = database();
      const endpoints = db.getGlobalSettings().customEndpoints ?? [];
      const desktop = liveDesktopModelSources((id) => db.providers.getProviderByProviderId(id));
      return {
        unavailableProviders: failures.map(({ providerId, errorKind }) => ({
          providerId,
          errorKind,
          available: false,
        })),
        models: availableModels.map((m) => ({
          id: m.id,
          display_name: m.name,
          description: m.description,
          alias: m.alias,
          provider: m.provider,
          contextWindow: m.contextWindow,
          context_window: m.contextWindow,
          autoCompactPercent: m.autoCompactPercent,
          thinkingModes: m.thinkingModes,
          effortLevels: m.effortLevels,
          codexReasoning: m.codexReasoning,
          available: m.available !== false && !unavailable.has(m.provider ?? ''),
          desktopControlEligible: seesScreenshots(
            { provider: m.provider, model: m.id },
            endpoints,
            desktop.provider(m.provider)
          ),
          type: 'model' as const,
        })),
        cached: !didRefresh && availableModels.length > 0,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to list models: ${errorMessage}`);
    }
  });

  messageHub.onRequest('session.resetQuery', async (data) => {
    const { sessionId: targetSessionId, restartQuery = true } = data as {
      sessionId: string;
      restartQuery?: boolean;
    };

    const agentSession = restartQuery
      ? await sessionManager.getSessionAsync(targetSessionId, { startQuery: false }, false)
      : await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }
    const resetData = agentSession.getSessionData();
    if (
      restartQuery &&
      isWorkflowSubSessionIdentity(resetData.id) &&
      !hasRuntimeWorkerOperations(resetData.config)
    ) {
      throw new Error(
        `Workflow session ${targetSessionId} is not resumable — provisioning skipped`
      );
    }

    const result = await agentSession.resetQuery({ restartQuery, hardReset: true });

    await internalEventBus.publish('agent.reset', {
      sessionId: targetSessionId,
      success: result.success,
      error: result.error,
    });

    return result;
  });

  messageHub.onRequest('session.cancelRateLimitRetry', async (data) => {
    const { sessionId: targetSessionId } = data as { sessionId: string };
    const agentSession = await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }
    await agentSession.cancelRateLimitRetry();
    return { success: true };
  });

  messageHub.onRequest('session.retryNowAfterRateLimit', async (data) => {
    const { sessionId: targetSessionId } = data as { sessionId: string };
    const agentSession = await sessionManager.getSessionAsync(
      targetSessionId,
      {
        startQuery: false,
      },
      false
    );
    if (!agentSession) {
      throw new Error('Session not found');
    }
    const resumed = await agentSession.retryNowAfterRateLimit();
    return { success: resumed };
  });

  messageHub.onRequest('session.messages.byStatus', async (data) => {
    const {
      sessionId: targetSessionId,
      status,
      limit = 20,
    } = data as {
      sessionId: string;
      status: 'deferred' | 'enqueued' | 'consumed';
      limit?: number;
    };

    if (!['deferred', 'enqueued', 'consumed'].includes(status)) {
      throw new Error('Invalid status');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error('Invalid limit: must be an integer between 1 and 1000');
    }

    const agentSession = await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }

    const db = sessionManager.getDatabase();
    return db.getUserMessagesByStatusAsync(targetSessionId, status, limit);
  });

  messageHub.onRequest('session.messages.removePending', async (data) => {
    const { sessionId: targetSessionId, messageDbId } = data as {
      sessionId?: string;
      messageDbId?: string;
    };

    if (!targetSessionId || !messageDbId) {
      throw new Error('sessionId and messageDbId are required');
    }

    const agentSession = await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }

    const removed = await agentSession.revokePendingDelivery(messageDbId, 'remove');
    if (!removed.changed) {
      return { removed: false };
    }

    await internalEventBus.publish('messages.statusChanged', {
      sessionId: targetSessionId,
      messageIds: [removed.dbId],
      status: 'removed',
    });

    return {
      removed: true,
      messageId: removed.dbId,
      status: 'enqueued',
      removedFromMemory: removed.removedFromMemory,
    };
  });

  messageHub.onRequest('session.messages.deferPending', async (data) => {
    const { sessionId: targetSessionId, messageDbId } = data as {
      sessionId?: string;
      messageDbId?: string;
    };

    if (!targetSessionId || !messageDbId) {
      throw new Error('sessionId and messageDbId are required');
    }

    const agentSession = await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }

    const deferred = await agentSession.revokePendingDelivery(messageDbId, 'defer');
    if (!deferred.changed) {
      return { deferred: false };
    }

    await internalEventBus.publish('messages.statusChanged', {
      sessionId: targetSessionId,
      messageIds: [deferred.dbId],
      status: 'deferred',
    });

    return {
      deferred: true,
      messageId: deferred.dbId,
      status: 'deferred',
      removedFromMemory: deferred.removedFromMemory,
    };
  });

  messageHub.onRequest('session.messages.promotePending', async (data) => {
    const { sessionId: targetSessionId, messageDbId } = data as {
      sessionId?: string;
      messageDbId?: string;
    };

    if (!targetSessionId || !messageDbId) {
      throw new Error('sessionId and messageDbId are required');
    }

    const db = sessionManager.getDatabase();
    const message = db.getMessageByStatusAndDbId(targetSessionId, 'deferred', messageDbId);

    if (!message || !isSDKUserMessage(message) || !message.uuid) {
      return { promoted: false };
    }

    const messageUuid = message.uuid;
    const agentSession = await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }

    const { activated } = await activatePrompts({
      db: db.getDatabase(),
      jobQueue: db.getJobQueueRepo(),
      sessionId: targetSessionId,
      messageUuids: [messageUuid],
      dbIds: [message.dbId],
      injectedMidTurn: true,
      origin: 'chat',
      publishStatusChanged: (messageIds) =>
        internalEventBus.publish('messages.statusChanged', {
          sessionId: targetSessionId,
          messageIds,
          status: 'enqueued',
        }),
    });
    const activatedEntry = activated[0];
    if (!activatedEntry) {
      return { promoted: false };
    }
    await agentSession.stateManager.setQueuedIfIdle(messageUuid).catch(() => {});

    return {
      promoted: true,
      messageId: message.dbId,
      status: 'enqueued',
    };
  });

  messageHub.onRequest('session.messages.retry', async (data) => {
    const { sessionId: targetSessionId, messageDbId } = data as {
      sessionId?: string;
      messageDbId?: string;
    };

    if (!targetSessionId || !messageDbId) {
      throw new Error('sessionId and messageDbId are required');
    }

    const db = sessionManager.getDatabase();
    const persistedStatus = db.getSession(targetSessionId)?.status;
    if (persistedStatus === 'archived' || persistedStatus === 'ended') {
      return { retried: false };
    }

    const message = db.getMessageByStatusAndDbId(targetSessionId, 'failed', messageDbId);

    if (!message || !isSDKUserMessage(message) || !message.uuid) {
      return { retried: false };
    }
    const messageUuid = message.uuid;

    const agentSession = await sessionManager.getSessionForControl(targetSessionId);
    if (!agentSession) {
      throw new Error('Session not found');
    }

    const retried = await retryPrompt({
      db: db.getDatabase(),
      jobQueue: db.getJobQueueRepo(),
      sdkMessageRepo: db.getSDKMessageRepo(),
      sessionId: targetSessionId,
      messageUuid,
      dbId: message.dbId,
      origin: 'chat',
      publishStatusChanged: (messageIds) =>
        internalEventBus.publish('messages.statusChanged', {
          sessionId: targetSessionId,
          messageIds,
          status: 'enqueued',
        }),
    });
    if (!retried) {
      return { retried: false };
    }
    await agentSession.stateManager.setQueuedIfIdle(messageUuid).catch(() => {});

    return {
      retried: true,
      messageId: retried.dbId,
      status: 'enqueued',
    };
  });

  messageHub.onRequest('session.sdkResumeChoice', async (data) => {
    const {
      sessionId: targetSessionId,
      choice,
      messageUuid,
    } = data as {
      sessionId: string;
      choice: 'start_fresh' | 'leave_as_is';
      messageUuid: string;
    };

    if (!targetSessionId || !choice || !messageUuid) {
      throw new Error('Missing required fields: sessionId, choice, messageUuid');
    }

    if (choice !== 'start_fresh' && choice !== 'leave_as_is') {
      throw new Error(`Invalid choice: ${choice}. Must be 'start_fresh' or 'leave_as_is'`);
    }

    const db = sessionManager.getDatabase();

    const resolvedMessage: HyperNeoActionMessage = {
      type: 'hyperneo_action',
      uuid: messageUuid,
      session_id: targetSessionId,
      action: 'sdk_resume_choice',
      resolved: true,
      chosenOption: choice,
      timestamp: Date.now(),
    };

    let repairError: string | undefined;
    let identityRollback:
      | {
          session: Session;
          sdkSessionId: string | undefined;
          sdkOriginPath: string | undefined;
        }
      | undefined;
    try {
      const current = await sessionManager.getSessionAsync(
        targetSessionId,
        {
          startQuery: false,
        },
        false
      );
      if (!current) {
        throw new Error(`Session not found: ${targetSessionId}`);
      }
      const currentData = current.getSessionData();
      if (
        isWorkflowSubSessionIdentity(currentData.id) &&
        !hasRuntimeWorkerOperations(currentData.config)
      ) {
        throw new Error(
          `Workflow session ${targetSessionId} is not resumable — provisioning skipped`
        );
      }
      if (choice === 'start_fresh') {
        identityRollback = {
          session: currentData,
          sdkSessionId: currentData.sdkSessionId,
          sdkOriginPath: currentData.sdkOriginPath,
        };
      } else {
        const transcript = await current.validateSdkTranscript();
        if (!transcript.valid) {
          repairError = transcript.repairError;
          const problem = transcript.repairError
            ? `could not be repaired: ${transcript.repairError}`
            : 'was not found';
          throw new Error(
            `SDK transcript for session ${targetSessionId} ${problem} — the session cannot ` +
              'resume as-is.'
          );
        }
      }
      await current.restart({
        skipTranscriptGuard: true,
        beforeStart: async () => {
          if (!identityRollback) return;
          await db.updateSession(targetSessionId, {
            sdkSessionId: undefined,
            sdkOriginPath: undefined,
          });
          currentData.sdkSessionId = undefined;
          currentData.sdkOriginPath = undefined;
        },
      });
      identityRollback = undefined;
      if (currentData.config.queryMode !== 'manual') {
        await current.replayPendingMessagesForImmediateMode();
      }
    } catch (err) {
      if (identityRollback) {
        const { session, sdkSessionId, sdkOriginPath } = identityRollback;
        await db.updateSession(targetSessionId, { sdkSessionId, sdkOriginPath });
        session.sdkSessionId = sdkSessionId;
        session.sdkOriginPath = sdkOriginPath;
      }
      log.warn(`session.sdkResumeChoice: restart after choice failed: ${err}`);
      const errorText = err instanceof Error ? err.message : String(err);
      const failedMessage: HyperNeoActionMessage = {
        ...resolvedMessage,
        resolved: false,
        ...(repairError ? { repairError } : {}),
        error: errorText,
      };
      await db.updateHyperNeoActionMessageByUuid(targetSessionId, messageUuid, failedMessage);
      messageHub.event(
        'state.sdkMessages.delta',
        { added: [failedMessage], timestamp: Date.now() },
        { channel: `session:${targetSessionId}` }
      );
      throw new Error(errorText);
    }

    await db.updateHyperNeoActionMessageByUuid(targetSessionId, messageUuid, resolvedMessage);

    messageHub.event(
      'state.sdkMessages.delta',
      { added: [resolvedMessage], timestamp: Date.now() },
      { channel: `session:${targetSessionId}` }
    );

    return { success: true };
  });
}
