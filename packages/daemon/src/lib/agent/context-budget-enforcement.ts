import type { ContextInfo, Session } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  type CompactionLimits,
  type CompactionRole,
  resolveCompactionPolicy,
} from '../neo/session-policy.ts';
import type { Logger } from '../logger.ts';
import type { SessionContextModelInfo } from '../model-service.ts';
import {
  type ContextBudgetDecision,
  contextBudgetThreshold,
  decideContextBudgetCompaction,
} from './context-budget-decision.ts';
import type { ContextTracker } from './context-tracker.ts';
import {
  COMPACT_SUMMARY_COMMAND,
  DESKTOP_CONTEXT_NOTICE,
  type MessageQueue,
} from './message-queue.ts';
import type { ProcessingStateManager } from './processing-state-manager.ts';
import { NATIVE_CONTEXT_WINDOW_PROVIDER_IDS } from './query-options-builder.js';

export interface DesktopContextBudget {
  noticed: boolean;
  gated: boolean;
  noticeId?: string;
  handoffUnavailable?: boolean;
}

export interface ContextBudgetEnforcementCtx {
  sessionId: string;
  providerId: string | undefined;
  reason: 'event-tick' | 'turn-end' | 'compact-boundary' | 'model-switch';
  contextInfo: ContextInfo;
  fallbackContextWindow: number | undefined;
  desktopContextBudget?: DesktopContextBudget;
  handoffPending?: boolean;
  clearedDeadCompaction: boolean;
  limitRecoveryPending: boolean;
  modelInputWaiting?: boolean;
  role?: CompactionRole;
  compaction?: Partial<CompactionLimits>;
  naturalTurnId?: string;
  contextTracker: ContextTracker;
  messageQueue: MessageQueue;
  stateManager: ProcessingStateManager;
  logger: Logger;
  budgetKey: number;
  decision: ContextBudgetDecision | null;
  compactionEnqueued: boolean;
}

export type ContextBudgetEnforcementInput = Omit<
  ContextBudgetEnforcementCtx,
  'budgetKey' | 'decision' | 'compactionEnqueued'
>;

export function resolveBudgetThresholds(
  ctx: ContextBudgetEnforcementCtx
): ContextBudgetEnforcementCtx {
  const effectiveWindow =
    ctx.contextInfo.totalCapacity > 0 ? ctx.contextInfo.totalCapacity : ctx.fallbackContextWindow;
  if (ctx.role && !ctx.desktopContextBudget) {
    const policy = resolveCompactionPolicy(
      ctx.role,
      effectiveWindow,
      ctx.compaction,
      ctx.providerId
    );
    return { ...ctx, budgetKey: policy.ok ? (policy.value.turnEndTokens ?? 0) : 0 };
  }
  return {
    ...ctx,
    budgetKey: contextBudgetThreshold(effectiveWindow ?? 0, ctx.contextInfo.autoCompactPercent),
  };
}

const lastAttempt = new WeakMap<ContextTracker, string>();

export function runContextBudgetDecision(
  ctx: ContextBudgetEnforcementCtx
): ContextBudgetEnforcementCtx {
  const effectiveWindow =
    ctx.contextInfo.totalCapacity > 0 ? ctx.contextInfo.totalCapacity : ctx.fallbackContextWindow;
  if (ctx.role && !ctx.desktopContextBudget) {
    const eligible =
      ctx.reason === 'turn-end' &&
      ctx.naturalTurnId &&
      lastAttempt.get(ctx.contextTracker) !== ctx.naturalTurnId &&
      ctx.budgetKey > 0 &&
      Number.isSafeInteger(ctx.contextInfo.totalUsed) &&
      ctx.contextInfo.totalUsed > ctx.budgetKey &&
      !ctx.stateManager.getIsCompacting() &&
      ctx.stateManager.getState().status !== 'interrupted' &&
      !ctx.messageQueue.size();
    return {
      ...ctx,
      decision: eligible
        ? { action: 'compact', reason: 'over_threshold_sdk_later' }
        : { action: 'none', reason: 'below_threshold' },
    };
  }
  return {
    ...ctx,
    decision: decideContextBudgetCompaction({
      totalUsed: ctx.contextInfo.totalUsed,
      configuredWindow: effectiveWindow,
      autoCompactPercent: ctx.contextInfo.autoCompactPercent,
      sdkAutoCompactEnabled: ctx.contextInfo.isAutoCompactEnabled,
      sdkAutoCompactThreshold: ctx.contextInfo.sdkAutoCompactThreshold,
      autoCompactThreshold: ctx.contextInfo.autoCompactThreshold,
      desktop: !!ctx.desktopContextBudget,
      noticed: ctx.desktopContextBudget?.noticed,
      gated:
        ctx.desktopContextBudget?.gated ||
        ctx.desktopContextBudget?.handoffUnavailable ||
        ctx.handoffPending,
      cooldownActive: ctx.contextTracker.isCoolingDown(ctx.budgetKey),
      compactingActive: ctx.stateManager.getIsCompacting(),
    }),
  };
}

export function enqueueBudgetCompaction(
  ctx: ContextBudgetEnforcementCtx
): ContextBudgetEnforcementCtx {
  if (ctx.role && ctx.naturalTurnId) lastAttempt.set(ctx.contextTracker, ctx.naturalTurnId);
  ctx.contextTracker.markCompactionTriggered(ctx.budgetKey);
  ctx.logger.info(
    `Daemon context-budget compaction for session ${ctx.sessionId} ` +
      `(provider=${ctx.providerId}, reason=${ctx.decision?.reason}, ` +
      `${ctx.contextInfo.totalUsed} >= ${ctx.budgetKey} tokens)`
  );
  void ctx.messageQueue
    .enqueue(COMPACT_SUMMARY_COMMAND, true, { durable: true, prepend: true })
    .catch((error) => {
      if (ctx.messageQueue.hasOutstandingInternalCompaction()) {
        return;
      }
      ctx.logger.warn(`compaction enqueue failed for session ${ctx.sessionId}:`, error);
      ctx.contextTracker.clearCompactionCooldown();
    });
  return { ...ctx, compactionEnqueued: true };
}

function applyDesktopBudgetDecision(ctx: ContextBudgetEnforcementCtx): ContextBudgetEnforcementCtx {
  const state = ctx.desktopContextBudget;
  if (state && ctx.decision?.action === 'gate') state.gated = true;
  if (state && ctx.decision?.action === 'notice') {
    state.noticed = true;
    state.noticeId = crypto.randomUUID();
    void ctx.messageQueue
      .enqueueWithId(state.noticeId, DESKTOP_CONTEXT_NOTICE, true, { durable: true })
      .catch((error) => {
        state.noticed = false;
        state.noticeId = undefined;
        ctx.logger.warn(
          `desktop context notice enqueue failed for session ${ctx.sessionId}:`,
          error
        );
      });
  }
  return ctx;
}

const runEnforceContextBudget = (
  superpipe({
    providerSkipsEnforcement: (ctx: ContextBudgetEnforcementCtx) =>
      !ctx.providerId ||
      (!ctx.role &&
        !ctx.desktopContextBudget &&
        NATIVE_CONTEXT_WINDOW_PROVIDER_IDS.includes(ctx.providerId) &&
        ctx.contextInfo.autoCompactPercentOverride === undefined),
    limitRecoveryOwnsTurn: (ctx: ContextBudgetEnforcementCtx) =>
      ctx.stateManager.getState().status === 'rate_limit_cooldown' || ctx.limitRecoveryPending,
    deadCompactionCleared: (ctx: ContextBudgetEnforcementCtx) => ctx.clearedDeadCompaction,
    userQuestionOutstanding: (ctx: ContextBudgetEnforcementCtx) =>
      ctx.stateManager.getState().status === 'waiting_for_input',
    queueShutDown: (ctx: ContextBudgetEnforcementCtx) =>
      !ctx.messageQueue.isRunning() && ctx.reason !== 'model-switch',
    compactionOutstanding: (ctx: ContextBudgetEnforcementCtx) =>
      ctx.messageQueue.hasOutstandingInternalCompaction(),
    turnStillRunning: (ctx: ContextBudgetEnforcementCtx) =>
      ctx.reason === 'event-tick' && ctx.stateManager.getState().status === 'processing',
    followUpTurnStarting: (ctx: ContextBudgetEnforcementCtx) => ctx.modelInputWaiting === true,
    budgetRequiresNoCompaction: (ctx: ContextBudgetEnforcementCtx) =>
      ctx.decision?.action !== 'compact',
  })('enforce-context-budget') as PipelineAPI
)
  .input(['ctx'])
  .pipe('!providerSkipsEnforcement', 'ctx')
  .pipe('!limitRecoveryOwnsTurn', 'ctx')
  .pipe('!userQuestionOutstanding', 'ctx')
  .pipe('!queueShutDown', 'ctx')
  .pipe('!deadCompactionCleared', 'ctx')
  .pipe(resolveBudgetThresholds, 'ctx', 'ctx')
  .pipe('!compactionOutstanding', 'ctx')
  .pipe(runContextBudgetDecision, 'ctx', 'ctx')
  .pipe(applyDesktopBudgetDecision, 'ctx', 'ctx')
  .pipe('!turnStillRunning', 'ctx')
  .pipe('!followUpTurnStarting', 'ctx')
  .pipe('!budgetRequiresNoCompaction', 'ctx')
  .pipe(enqueueBudgetCompaction, 'ctx', 'ctx')
  .end('ctx') as (ctx: ContextBudgetEnforcementCtx) => ContextBudgetEnforcementCtx;

export function enforceContextBudget(
  input: ContextBudgetEnforcementInput
): ContextBudgetEnforcementCtx {
  return runEnforceContextBudget({
    ...input,
    budgetKey: 0,
    decision: null,
    compactionEnqueued: false,
  });
}

export interface ContextBudgetReevaluationCtx {
  session: Session;
  trackerInfo: ContextInfo;
  getDesktopContextBudget?: () => DesktopContextBudget | undefined;
  resolveModelInfo: () => Promise<SessionContextModelInfo | null>;
  limitRecoveryPending: boolean;
  contextTracker: ContextTracker;
  messageQueue: MessageQueue;
  stateManager: ProcessingStateManager;
  logger: Logger;
  fenceModel: string;
  fenceProvider: string | undefined;
  queueClearEpochAtStart: number;
  userInterruptEpochAtStart: number;
  modelInfo: SessionContextModelInfo | null;
  compactionEnqueued: boolean;
}

export type ContextBudgetReevaluationInput = Omit<
  ContextBudgetReevaluationCtx,
  'fenceModel' | 'fenceProvider' | 'modelInfo' | 'compactionEnqueued'
>;

export function revokeSupersededCompactions(
  ctx: ContextBudgetReevaluationCtx
): ContextBudgetReevaluationCtx {
  const revoked = ctx.messageQueue.removePendingInternalCompactions();
  if (revoked > 0) {
    ctx.contextTracker.clearCompactionCooldown();
  }
  return ctx;
}

export async function resolveReevaluationModelInfo(
  ctx: ContextBudgetReevaluationCtx
): Promise<ContextBudgetReevaluationCtx> {
  return { ...ctx, modelInfo: await ctx.resolveModelInfo() };
}

export function runReevaluationEnforcement(
  ctx: ContextBudgetReevaluationCtx
): ContextBudgetReevaluationCtx {
  const modelInfo = ctx.modelInfo;
  const trackerInfo = ctx.contextTracker.getContextInfo();
  if (!trackerInfo || trackerInfo.totalUsed <= 0) {
    return ctx;
  }
  const contextInfo: ContextInfo = {
    ...trackerInfo,
    totalCapacity:
      modelInfo?.contextWindow && modelInfo.contextWindow > 0
        ? modelInfo.contextWindow
        : trackerInfo.totalCapacity,
    autoCompactPercent: modelInfo ? modelInfo.autoCompactPercent : trackerInfo.autoCompactPercent,
    autoCompactPercentOverride: modelInfo?.autoCompactPercentOverride,
  };
  const outcome = enforceContextBudget({
    sessionId: ctx.session.id,
    providerId: ctx.session.config.provider,
    reason: 'model-switch',
    desktopContextBudget: ctx.getDesktopContextBudget?.(),
    handoffPending: !!ctx.session.metadata?.pendingHandoff,
    contextInfo,
    fallbackContextWindow: modelInfo?.contextWindow,
    clearedDeadCompaction: false,
    limitRecoveryPending: ctx.limitRecoveryPending,
    contextTracker: ctx.contextTracker,
    messageQueue: ctx.messageQueue,
    stateManager: ctx.stateManager,
    logger: ctx.logger,
  });
  return { ...ctx, compactionEnqueued: outcome.compactionEnqueued };
}

const runReevaluateContextBudget = (
  superpipe({
    modelFenceChanged: (ctx: ContextBudgetReevaluationCtx) =>
      ctx.session.config.model !== ctx.fenceModel ||
      ctx.session.config.provider !== ctx.fenceProvider,
    modelInfoUnresolved: (ctx: ContextBudgetReevaluationCtx) => ctx.modelInfo === null,
    queueClearedDuringEvaluation: (ctx: ContextBudgetReevaluationCtx) =>
      ctx.messageQueue.getClearEpoch() !== ctx.queueClearEpochAtStart ||
      ctx.messageQueue.getUserInterruptEpoch() !== ctx.userInterruptEpochAtStart,
  })('reevaluate-context-budget') as PipelineAPI
)
  .input(['ctx'])
  .pipe(resolveReevaluationModelInfo, 'ctx', 'ctx')
  .pipe('!modelFenceChanged', 'ctx')
  .pipe('!modelInfoUnresolved', 'ctx')
  .pipe('!queueClearedDuringEvaluation', 'ctx')
  .pipe(revokeSupersededCompactions, 'ctx', 'ctx')
  .pipe(runReevaluationEnforcement, 'ctx', 'ctx')
  .endAsync('ctx');

export function runContextBudgetReevaluation(
  input: ContextBudgetReevaluationInput
): Promise<ContextBudgetReevaluationCtx> {
  return runReevaluateContextBudget({
    ...input,
    fenceModel: input.session.config.model,
    fenceProvider: input.session.config.provider,
    modelInfo: null,
    compactionEnqueued: false,
  }) as Promise<ContextBudgetReevaluationCtx>;
}
