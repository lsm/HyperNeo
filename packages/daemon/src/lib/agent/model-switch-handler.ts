import { storedThinking } from '../thinking-level-write.ts';
import type {
  Provider,
  Session,
  SessionConfig,
  CurrentModelInfo,
  Thinking,
  MessageHub,
  AgentProcessingState,
} from '@hyperneo/shared';
import type { SessionRuntimeSettingsSnapshot } from '../../storage/repositories/session-runtime-settings-write.ts';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import type { Database } from '../../storage/database.ts';
import type { ErrorManager } from '../error-manager.ts';
import { ErrorCategory } from '../error-manager.ts';
import type { Logger } from '../logger.ts';
import {
  isValidModel,
  resolveModelAlias,
  getModelInfo,
  resolveSessionContextModelInfo,
} from '../model-service.ts';
import { getProviderRegistry } from '../providers/factory.js';
import { providerSessionConfigForSession } from '../providers/session-config.js';
import { inferProviderForModel } from '../providers/registry.ts';
import { KimiProvider } from '../providers/kimi-provider.js';
import { rewriteSessionFileForProviderSwitch } from '../sdk-session-file-manager.ts';
import type { ContextTracker } from './context-tracker.ts';
import type { MessageQueue } from './message-queue.ts';
import type { ProcessingStateManager } from './processing-state-manager.ts';
import type { QueryLifecycleManager } from './query-lifecycle-manager.ts';
import { queryCompactionSettings, type QueryLike } from './query-like.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { sessionSdkPath } from '../session/sdk-path.ts';
import { decideSwitch, engineForProvider, oxapModelSwitchRefusal } from './session-engine.ts';
import { neoSessionCompactPercent, neoSessionHardLimit } from '../neo/session-policy.ts';

const ONE_M_SUFFIX = /\[1m\]$/i;
type ModelPair = Pick<SessionConfig, 'model' | 'provider'>;

export function modelSwitchTiming(
  status: AgentProcessingState['status'],
  live = false
): 'now' | 'next_turn' {
  return live || status === 'idle' ? 'now' : 'next_turn';
}

type LiveSwitchSide = {
  provider: string | undefined;
  contextWindow?: number;
  effortLevels?: readonly string[];
  autoCompactPercent?: number;
  hardLimitTokens?: number;
};

const LIVE_SWITCH_PROVIDERS = new Set(['anthropic', 'glm', 'deepseek', 'kimi']);

export function wireModelForLiveSwitch(
  model: string,
  translated: string,
  routed: string | undefined
): string {
  return translated === 'default' ? (routed ?? model) : translated;
}

export function canSwitchModelLive(previous: LiveSwitchSide, next: LiveSwitchSide) {
  return (
    LIVE_SWITCH_PROVIDERS.has(previous.provider ?? '') &&
    previous.provider === next.provider &&
    previous.contextWindow === next.contextWindow &&
    previous.autoCompactPercent === next.autoCompactPercent &&
    previous.hardLimitTokens === next.hardLimitTokens &&
    (previous.effortLevels ?? []).join() === (next.effortLevels ?? []).join()
  );
}

export function gateSwitchIdle(guarded: boolean, busy: boolean) {
  return guarded && busy ? { reason: 'session_busy' as const } : { value: true as const };
}

export function gateSwitchPair(guarded: boolean, expected: ModelPair, current: ModelPair) {
  return guarded && (expected.model !== current.model || expected.provider !== current.provider)
    ? { reason: 'session_settings_changed' as const }
    : { value: true as const };
}

export function gateSwitchTurn(guarded: boolean, expected?: number, current?: number) {
  return guarded && (expected === undefined || expected !== current)
    ? { reason: 'session_turn_changed' as const }
    : { value: true as const };
}

const admitNonInterruptingSwitch = (superpipe({})('non-interrupting-model-switch') as PipelineAPI)
  .input(['guarded', 'busy', 'expected', 'current', 'generation', 'currentGeneration'])
  .pipe(gateSwitchIdle, ['guarded', 'busy'], 'result:admission')
  .pipe(gateSwitchPair, ['guarded', 'expected', 'current'], 'result:admission')
  .pipe(gateSwitchTurn, ['guarded', 'generation', 'currentGeneration'], 'result:admission')
  .end('admission') as (
  guarded: boolean,
  busy: boolean,
  expected: ModelPair,
  current: ModelPair,
  generation?: number,
  currentGeneration?: number
) => true | 'session_busy' | 'session_settings_changed' | 'session_turn_changed';

export interface RuntimeSettingsCommit {
  readonly snapshot: SessionRuntimeSettingsSnapshot;
  readonly thinkingLevel?: Thinking;
  readonly isCurrentOwner?: () => boolean;
}

export function gateCommitOwner(owned: boolean) {
  return owned ? { value: true as const } : { reason: 'session_settings_changed' as const };
}

const PROCESSING_STATUSES = new Set([
  'idle',
  'queued',
  'processing',
  'waiting_for_input',
  'rate_limit_cooldown',
  'interrupted',
]);

export function snapshotPair(snapshot: SessionRuntimeSettingsSnapshot): ModelPair {
  const config = JSON.parse(snapshot.config) as { model?: unknown; provider?: unknown };
  if (typeof config.model !== 'string')
    throw new Error(`runtime settings commit: snapshot ${snapshot.id} has no model`);
  return { model: config.model, provider: config.provider as Provider };
}

export function snapshotProcessingStatus(snapshot: SessionRuntimeSettingsSnapshot): string | null {
  const corrupt = `runtime settings commit: corrupt processing state for ${snapshot.id}`;
  if (snapshot.processingState === null) return null;
  let status: unknown = null;
  try {
    status = (JSON.parse(snapshot.processingState) as { status?: unknown } | null)?.status;
  } catch {
    status = null;
  }
  if (typeof status !== 'string' || !PROCESSING_STATUSES.has(status)) throw new Error(corrupt);
  return status;
}

export function gateCommitTarget(
  snapshot: SessionRuntimeSettingsSnapshot,
  pair: ModelPair,
  sessionId: string,
  expected: ModelPair,
  current: ModelPair
) {
  return snapshot.id !== sessionId ||
    snapshot.status !== 'active' ||
    snapshot.archivedAt !== null ||
    pair.model !== expected.model ||
    pair.provider !== expected.provider ||
    pair.model !== current.model ||
    pair.provider !== current.provider
    ? { reason: 'session_settings_changed' as const }
    : { value: true as const };
}

export function gateCommitIdle(
  snapshotStatus: string | null,
  nativeStatus: string,
  queued: boolean,
  queryActive: boolean
) {
  return (snapshotStatus !== null && snapshotStatus !== 'idle') ||
    nativeStatus !== 'idle' ||
    queued ||
    queryActive
    ? { reason: 'session_busy' as const }
    : { value: true as const };
}

export function gateCommitTurn(generation?: number, currentGeneration?: number) {
  return gateSwitchTurn(true, generation, currentGeneration);
}

const admitRuntimeSettingsCommit = (superpipe({})('runtime-settings-commit') as PipelineAPI)
  .input([
    'owned',
    'snapshot',
    'capturedPair',
    'sessionId',
    'expected',
    'current',
    'snapshotStatus',
    'nativeStatus',
    'queued',
    'queryActive',
    'generation',
    'currentGeneration',
  ])
  .pipe(
    gateCommitTarget,
    ['snapshot', 'capturedPair', 'sessionId', 'expected', 'current'],
    'result:admission'
  )
  .pipe(
    gateCommitIdle,
    ['snapshotStatus', 'nativeStatus', 'queued', 'queryActive'],
    'result:admission'
  )
  .pipe(gateCommitTurn, ['generation', 'currentGeneration'], 'result:admission')
  .pipe(gateCommitOwner, ['owned'], 'result:admission')
  .end('admission') as (
  owned: boolean,
  snapshot: SessionRuntimeSettingsSnapshot,
  capturedPair: ModelPair,
  sessionId: string,
  expected: ModelPair,
  current: ModelPair,
  snapshotStatus: string | null,
  nativeStatus: string,
  queued: boolean,
  queryActive: boolean,
  generation?: number,
  currentGeneration?: number
) => true | 'session_busy' | 'session_settings_changed' | 'session_turn_changed';

function preserveK3OneMSuffix(requestedModel: string, resolvedModel: string): string {
  if (
    ONE_M_SUFFIX.test(requestedModel.trim()) &&
    !ONE_M_SUFFIX.test(resolvedModel) &&
    KimiProvider.isKimiK3OneMModel(resolvedModel)
  ) {
    return `${resolvedModel}[1m]`;
  }
  return resolvedModel;
}

export interface ModelSwitchHandlerContext {
  readonly session: Session;
  readonly db: Database;
  readonly messageHub: MessageHub;
  readonly internalEventBus: InternalEventBus<DaemonInternalEventMap>;
  readonly contextTracker: ContextTracker;
  readonly stateManager: ProcessingStateManager;
  readonly errorManager: ErrorManager;
  readonly logger: Logger;
  readonly lifecycleManager: QueryLifecycleManager;

  readonly queryObject: QueryLike | null;
  readonly queryPromise: Promise<void> | null;
  readonly messageQueue: MessageQueue;
  getQueryGeneration?(): number;
  reevaluateContextBudgetAfterModelSwitch?(): Promise<void>;
  stopLoginHolds?(): void;
}

export interface ModelSwitchResult {
  success: boolean;
  model: string;
  error?: string;
  reported?: true;
}

export class ModelSwitchHandler {
  constructor(private ctx: ModelSwitchHandlerContext) {}

  private getSDKWorkspacePath(): string {
    const { session } = this.ctx;
    return sessionSdkPath(session) ?? process.cwd();
  }

  private async rewriteHistoryForProviderSwitch(
    previousProvider: string,
    newProvider: string
  ): Promise<void> {
    const { session, logger } = this.ctx;

    if (previousProvider === newProvider) return;
    if (!session.sdkSessionId) return;

    const workspacePath = this.getSDKWorkspacePath();
    const result = await rewriteSessionFileForProviderSwitch(
      workspacePath,
      session.sdkSessionId,
      previousProvider,
      newProvider
    );

    if (result.stripped) {
      logger.info(
        `Cleaned JSONL for cross-provider switch ${previousProvider} → ${newProvider} ` +
          `(${result.thinkingBlocksRemoved} thinking block(s) removed)` +
          (result.backupPath ? ` (backup: ${result.backupPath})` : '')
      );
    }
  }

  getCurrentModel(): CurrentModelInfo {
    return {
      id: this.ctx.session.config.model,
      info: null,
    };
  }

  private isQueryActiveOrStarting(): boolean {
    return Boolean(
      this.ctx.queryObject || this.ctx.queryPromise || this.ctx.messageQueue.isRunning()
    );
  }

  private liveWireModel(model: string, providerId: string): string {
    if (providerId === 'anthropic') {
      return getProviderRegistry().get(providerId)?.translateModelIdForSdk?.(model) ?? model;
    }
    const provider = getProviderRegistry().get(providerId);
    let envVars: Record<string, string | undefined> = {};
    try {
      envVars =
        provider?.buildSdkConfig(model, providerSessionConfigForSession(this.ctx.session))
          .envVars ?? {};
    } catch {}
    const sdkModel = envVars.ANTHROPIC_MODEL ?? provider?.translateModelIdForSdk?.(model) ?? model;
    return wireModelForLiveSwitch(model, sdkModel, envVars.ANTHROPIC_DEFAULT_SONNET_MODEL);
  }

  async canSwitchLive(newModel: string, newProvider: string): Promise<boolean> {
    const { session, queryObject } = this.ctx;
    const provider = session.config.provider;
    if (!queryObject?.setModel || !canSwitchModelLive({ provider }, { provider: newProvider }))
      return false;
    const [current, next] = await Promise.all([
      resolveSessionContextModelInfo(session),
      resolveSessionContextModelInfo({
        ...session,
        config: { ...session.config, model: newModel, provider: newProvider as Provider },
      }),
    ]);
    if (this.ctx.queryObject !== queryObject) return false;
    const activeCompaction = queryCompactionSettings.get(queryObject);
    const efforts = getProviderRegistry().get(newProvider);
    const scoped = providerSessionConfigForSession(session);
    const scopedWindow = (model: string, fallbackWindow: number | undefined) => {
      try {
        return efforts?.getModelContextWindow?.(model, scoped) ?? fallbackWindow;
      } catch {
        return fallbackWindow;
      }
    };
    const currentWindow = scopedWindow(session.config.model, current.modelInfo?.contextWindow);
    const nextWindow = scopedWindow(newModel, next.modelInfo?.contextWindow);
    return canSwitchModelLive(
      {
        provider,
        contextWindow: currentWindow,
        hardLimitTokens: activeCompaction
          ? activeCompaction.hardLimitTokens
          : neoSessionHardLimit(this.ctx.db, session, currentWindow),
        effortLevels: efforts?.getModelEffortLevels?.(session.config.model, scoped),
        autoCompactPercent: activeCompaction
          ? activeCompaction.autoCompactPercent
          : session.config.autoCompactPercent,
      },
      {
        provider: newProvider,
        contextWindow: nextWindow,
        hardLimitTokens: neoSessionHardLimit(
          this.ctx.db,
          {
            ...session,
            config: {
              ...session.config,
              model: preserveK3OneMSuffix(newModel, next.modelInfo?.id ?? newModel),
              provider: newProvider as Provider,
            },
          },
          nextWindow
        ),
        effortLevels: efforts?.getModelEffortLevels?.(newModel, scoped),
        autoCompactPercent: neoSessionCompactPercent(this.ctx.db, session),
      }
    );
  }

  async invalidModel(
    newModel: string,
    newProvider: string,
    thinkingLevel?: Thinking
  ): Promise<string | null> {
    const { session, db } = this.ctx;
    const switched = decideSwitch(
      session.config,
      newProvider,
      engineForProvider(newProvider, () => db.providers.getProviderByProviderId(newProvider))
    );
    if (switched !== true) return switched;
    const locked = oxapModelSwitchRefusal(
      session.config,
      session.sdkSessionId,
      newModel,
      thinkingLevel
    );
    if (locked) return locked;
    const sessionApiKey =
      newProvider === session.config.provider ? session.config.providerConfig?.apiKey : undefined;
    return (await isValidModel(newModel, 'global', newProvider, sessionApiKey))
      ? null
      : `Invalid model: ${newModel}. Use a valid model ID or alias.`;
  }

  async switchModel(
    newModel: string,
    newProvider: string,
    nonInterrupting = false,
    commit?: RuntimeSettingsCommit,
    deferQueryStart = false,
    thinkingLevel?: Thinking
  ): Promise<ModelSwitchResult> {
    if (commit && !nonInterrupting)
      throw new Error('runtime settings commit requires the non-interrupting opt-in');
    const {
      session,
      db,
      internalEventBus,
      contextTracker,
      stateManager,
      errorManager,
      logger,
      lifecycleManager,
    } = this.ctx;

    const previousModel = session.config.model;
    const previousThinking = session.config.thinkingLevel;
    const originalProvider = session.config.provider;
    const originalPair = { model: previousModel, provider: originalProvider };
    const generation = this.ctx.getQueryGeneration?.();
    let appliedPair: ModelPair | null = null;
    let durableCommit = false;
    const previousProvider =
      originalProvider ?? (previousModel ? inferProviderForModel(previousModel) : undefined);
    const previousSdkSessionId = session.sdkSessionId;
    const previousSdkOriginPath = session.sdkOriginPath;
    const previousMetadata = session.metadata;
    const capturedPair = commit ? snapshotPair(commit.snapshot) : null;
    const capturedStatus = commit ? snapshotProcessingStatus(commit.snapshot) : null;
    if (commit && capturedPair) {
      const early = gateCommitTarget(
        commit.snapshot,
        capturedPair,
        session.id,
        originalPair,
        session.config
      );
      if ('reason' in early)
        return { success: false, model: session.config.model, error: early.reason };
    }

    try {
      if (!previousProvider) {
        throw new Error('Session has no provider configured');
      }

      const invalid = await this.invalidModel(
        newModel,
        newProvider,
        commit?.thinkingLevel ?? thinkingLevel
      );
      if (invalid) {
        logger.error(invalid);
        return { success: false, model: session.config.model, error: invalid };
      }

      const modelInfo = await getModelInfo(newModel, 'global', newProvider);
      const live = !deferQueryStart && (await this.canSwitchLive(newModel, newProvider));
      const resolvedModel = preserveK3OneMSuffix(newModel, modelInfo?.id ?? newModel);

      const currentResolvedModel = preserveK3OneMSuffix(
        session.config.model,
        await resolveModelAlias(session.config.model, 'global', previousProvider)
      );

      if (
        !commit &&
        thinkingLevel === undefined &&
        currentResolvedModel === resolvedModel &&
        session.config.provider === newProvider
      ) {
        return {
          success: true,
          model: resolvedModel,
          error: `Already using ${modelInfo?.name || resolvedModel}`,
        };
      }

      const providerRegistry = getProviderRegistry();
      const newProviderInstance = providerRegistry.detectProviderForModel(
        resolvedModel,
        newProvider
      );

      if (!newProviderInstance) {
        const errMsg = `Cannot switch to model '${resolvedModel}': provider '${newProvider}' is not registered.`;
        logger.error(errMsg);
        return { success: false, model: session.config.model, error: errMsg };
      }

      const admission = admitNonInterruptingSwitch(
        nonInterrupting,
        this.isQueryActiveOrStarting(),
        originalPair,
        session.config,
        generation,
        this.ctx.getQueryGeneration?.()
      );
      if (admission !== true)
        return { success: false, model: session.config.model, error: admission };
      const nextProvider = newProviderInstance.id as Provider;

      appliedPair = { model: resolvedModel, provider: nextProvider };
      const nextThinking = commit?.thinkingLevel ?? thinkingLevel;
      const thinkingPatch =
        nextThinking === undefined ? {} : { thinkingLevel: storedThinking(nextThinking) };
      if (commit) {
        const admitted = admitRuntimeSettingsCommit(
          commit.isCurrentOwner?.() ?? true,
          commit.snapshot,
          capturedPair as ModelPair,
          session.id,
          originalPair,
          session.config,
          capturedStatus,
          stateManager.getState().status,
          this.ctx.messageQueue.hasQueuedMessages(),
          this.isQueryActiveOrStarting(),
          generation,
          this.ctx.getQueryGeneration?.()
        );
        if (admitted !== true)
          return { success: false, model: session.config.model, error: admitted };
        durableCommit =
          (await this.ctx.db.casSessionRuntimeSettings(commit.snapshot, {
            model: resolvedModel,
            provider: nextProvider,
            thinkingLevel: thinkingPatch.thinkingLevel,
          })) === 'won';
        if (!durableCommit)
          return { success: false, model: session.config.model, error: 'session_settings_changed' };
      }
      if (!this.isQueryActiveOrStarting()) {
        this.ctx.stopLoginHolds?.();
        session.config.model = resolvedModel;
        session.config.provider = nextProvider;
        Object.assign(session.config, thinkingPatch);
        if (!commit) {
          await db.updateSession(session.id, {
            config: {
              model: resolvedModel,
              provider: nextProvider,
              ...thinkingPatch,
            } as SessionConfig,
          });
        }

        contextTracker.setModel(resolvedModel);

        if (nonInterrupting)
          await this.rewriteHistoryForProviderSwitch(previousProvider, newProviderInstance.id);
        const reevaluation = this.ctx.reevaluateContextBudgetAfterModelSwitch?.();
        await internalEventBus.publish('session.updated', {
          sessionId: session.id,
          source: 'model-switch',
          session: { config: session.config },
        });

        if (!nonInterrupting)
          await this.rewriteHistoryForProviderSwitch(previousProvider, newProviderInstance.id);

        if (reevaluation) {
          try {
            await reevaluation;
          } catch (error) {
            logger.warn(`post-switch context budget evaluation failed for ${session.id}:`, error);
          }
        }
      } else {
        this.ctx.stopLoginHolds?.();
        session.config.model = resolvedModel;
        session.config.provider = nextProvider;
        Object.assign(session.config, thinkingPatch);
        await db.updateSession(session.id, {
          config: {
            model: resolvedModel,
            provider: nextProvider,
            ...thinkingPatch,
          } as SessionConfig,
        });

        contextTracker.setModel(resolvedModel);

        await internalEventBus.publish('session.updated', {
          sessionId: session.id,
          source: 'model-switch',
          session: { config: session.config },
        });

        if (live && this.ctx.queryObject?.setModel) {
          await this.ctx.queryObject.setModel(this.liveWireModel(resolvedModel, nextProvider));
          await this.ctx.reevaluateContextBudgetAfterModelSwitch?.();
          if (nextProvider !== 'anthropic') await lifecycleManager.restartWhenIdle();
        } else {
          const cleanHistory = () =>
            this.rewriteHistoryForProviderSwitch(previousProvider, newProviderInstance.id);
          if (deferQueryStart) {
            await lifecycleManager.stop();
            await cleanHistory();
          } else
            await lifecycleManager.restart({
              beforeStart: async () => {
                await cleanHistory();
                await this.ctx.reevaluateContextBudgetAfterModelSwitch?.();
              },
            });
        }
      }

      const selectedModel = session.config.model;
      contextTracker.setModel(selectedModel);

      return {
        success: true,
        model: selectedModel,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`Model switch failed:`, error);

      if (commit) {
        if (!durableCommit)
          return { success: false, model: session.config.model, error: errorMessage };
        logger.warn(`post-commit runtime settings side effect failed for ${session.id}:`, error);
        return { success: true, model: session.config.model, error: errorMessage };
      }

      if (
        nonInterrupting &&
        (!appliedPair ||
          admitNonInterruptingSwitch(
            true,
            this.isQueryActiveOrStarting(),
            appliedPair,
            session.config,
            generation,
            this.ctx.getQueryGeneration?.()
          ) !== true)
      )
        return { success: false, model: session.config.model, error: errorMessage };

      session.config.model = previousModel;
      session.config.provider = originalProvider;
      session.config.thinkingLevel = previousThinking;
      session.sdkSessionId = previousSdkSessionId;
      session.sdkOriginPath = previousSdkOriginPath;
      session.metadata = previousMetadata;
      await db.updateSession(session.id, {
        config: {
          model: previousModel,
          provider: originalProvider,
          ...(thinkingLevel === undefined ? {} : { thinkingLevel: previousThinking }),
        } as SessionConfig,
        sdkSessionId: previousSdkSessionId,
        sdkOriginPath: previousSdkOriginPath,
        metadata: previousMetadata,
      });
      contextTracker.setModel(previousModel);
      await this.ctx.reevaluateContextBudgetAfterModelSwitch?.();
      await internalEventBus.publish('session.updated', {
        sessionId: session.id,
        source: 'model-switch-rollback',
        session: { config: session.config },
      });

      await errorManager.handleError(
        session.id,
        error as Error,
        ErrorCategory.MODEL,
        `Failed to switch model: ${errorMessage}`,
        stateManager.getState(),
        {
          requestedModel: newModel,
          currentModel: session.config.model,
        }
      );

      return {
        success: false,
        model: session.config.model,
        error: errorMessage,
        reported: true,
      };
    }
  }
}
