import { describe, expect, it, mock } from 'bun:test';
import type { ContextInfo, Session } from '@hyperneo/shared';
import {
  type ContextBudgetEnforcementInput,
  type ContextBudgetReevaluationInput,
  enforceContextBudget,
  enqueueBudgetCompaction,
  resolveBudgetThresholds,
  runContextBudgetDecision,
  runContextBudgetReevaluation,
} from '../../../../src/lib/agent/context-budget-enforcement';
import type { ContextTracker } from '../../../../src/lib/agent/context-tracker';
import { DESKTOP_CONTEXT_NOTICE, MessageQueue } from '../../../../src/lib/agent/message-queue';
import type { ProcessingStateManager } from '../../../../src/lib/agent/processing-state-manager';
import { Logger } from '../../../../src/lib/logger';

const COMPACT_WITH_SUMMARY_LIMIT =
  '/compact Keep the summary near 2,000 tokens, with only the goal, the state reached, open steps, and the last observation.';

function enforcementHarness(overrides?: {
  providerId?: string;
  totalUsed?: number;
  totalCapacity?: number;
  clearedDeadCompaction?: boolean;
  limitRecoveryPending?: boolean;
  isCoolingDown?: boolean;
  compactionOutstanding?: boolean;
  queueRunning?: boolean;
  processingStatus?: string;
  reason?: 'event-tick' | 'turn-end' | 'compact-boundary' | 'model-switch';
}) {
  const contextInfo = {
    totalUsed: overrides?.totalUsed ?? 950_000,
    totalCapacity: overrides?.totalCapacity ?? 1_000_000,
    percentUsed: 95,
    breakdown: {},
    isAutoCompactEnabled: true,
  } as unknown as ContextInfo;
  const markCompactionTriggered = mock(() => {});
  const clearCompactionCooldown = mock(() => {});
  const contextTracker = {
    isCoolingDown: mock(() => overrides?.isCoolingDown ?? false),
    markCompactionTriggered,
    clearCompactionCooldown,
  } as unknown as ContextTracker;
  const enqueue = mock(async () => 'compact-id');
  const messageQueue = {
    enqueue,
    size: () => 0,
    hasOutstandingInternalCompaction: mock(() => overrides?.compactionOutstanding ?? false),
    isRunning: mock(() => overrides?.queueRunning ?? true),
  } as unknown as MessageQueue;
  const stateManager = {
    getIsCompacting: mock(() => false),
    getState: mock(() => ({
      phase: 'idle',
      status: overrides?.processingStatus ?? 'idle',
    })),
  } as unknown as ProcessingStateManager;

  const input: ContextBudgetEnforcementInput = {
    sessionId: 'enforcement-session',
    providerId: 'providerId' in (overrides ?? {}) ? overrides?.providerId : 'openrouter',
    reason: overrides?.reason ?? 'turn-end',
    contextInfo,
    fallbackContextWindow: 262_144,
    clearedDeadCompaction: overrides?.clearedDeadCompaction ?? false,
    limitRecoveryPending: overrides?.limitRecoveryPending ?? false,
    contextTracker,
    messageQueue,
    stateManager,
    logger: new Logger('enforcement-test'),
  };
  return { input, enqueue, markCompactionTriggered };
}

describe('enforce-context-budget stages', () => {
  it('resolveBudgetThresholds keys the budget to the reported capacity', () => {
    const { input } = enforcementHarness();
    const ctx = resolveBudgetThresholds({
      ...input,
      budgetKey: 0,
      decision: null,
      compactionEnqueued: false,
    });
    expect(ctx.budgetKey).toBe(900_000);
  });

  it('resolveBudgetThresholds falls back to the configured window when capacity is zero', () => {
    const { input } = enforcementHarness({ totalCapacity: 0 });
    const ctx = resolveBudgetThresholds({
      ...input,
      budgetKey: 0,
      decision: null,
      compactionEnqueued: false,
    });
    expect(ctx.budgetKey).toBe(235_929);
  });

  it('runContextBudgetDecision delegates to the decision pipeline', () => {
    const { input } = enforcementHarness();
    const ctx = runContextBudgetDecision({
      ...input,
      budgetKey: 900_000,
      decision: null,
      compactionEnqueued: false,
    });
    expect(ctx.decision).toEqual({ action: 'compact', reason: 'over_threshold_sdk_unknown' });
  });

  it('enqueueBudgetCompaction marks the cooldown and enqueues a durable prepended /compact', async () => {
    const { input, enqueue, markCompactionTriggered } = enforcementHarness();
    const ctx = enqueueBudgetCompaction({
      ...input,
      budgetKey: 900_000,
      decision: { action: 'compact', reason: 'over_threshold_sdk_unknown' },
      compactionEnqueued: false,
    });
    expect(ctx.compactionEnqueued).toBe(true);
    expect(markCompactionTriggered).toHaveBeenCalledWith(900_000);
    expect(enqueue).toHaveBeenCalledWith(COMPACT_WITH_SUMMARY_LIMIT, true, {
      durable: true,
      prepend: true,
    });
  });
});

describe('enforce-context-budget pipeline', () => {
  it('delivers one desktop notice after an earlier queued notice is cleared', async () => {
    const { input } = enforcementHarness({ reason: 'model-switch', totalUsed: 710_000 });
    const messageQueue = new MessageQueue();
    const desktop = {
      ...input,
      messageQueue,
      desktopContextBudget: { noticed: false, gated: false },
    };
    try {
      enforceContextBudget(desktop);
      messageQueue.clear();
      await new Promise<void>((done) => setImmediate(done));
      enforceContextBudget(desktop);
      enforceContextBudget(desktop);
      expect(messageQueue.size()).toBe(1);
      messageQueue.start();
      const next = await messageQueue.messageGenerator(input.sessionId).next();
      expect(next.done).toBe(false);
      if (!next.done) {
        expect(next.value.message.message.content).toEqual([
          { type: 'text', text: DESKTOP_CONTEXT_NOTICE },
        ]);
        next.value.onSent();
      }
    } finally {
      messageQueue.clear();
      messageQueue.stop();
    }
  });

  it.each(['anthropic', 'anthropic-copilot', 'anthropic-codex', 'glm'])(
    'enforces the same explicit per-session percentage for %s',
    (providerId) => {
      for (const sessionId of ['neo:fixture', 'ordinary']) {
        const { input, enqueue } = enforcementHarness({ providerId, totalUsed: 700_000 });
        input.sessionId = sessionId;
        input.contextInfo = {
          ...input.contextInfo,
          autoCompactPercent: 70,
          autoCompactPercentOverride: 70,
        };
        expect(
          enforceContextBudget({
            ...input,
            contextInfo: { ...input.contextInfo, totalUsed: 699_999 },
          }).compactionEnqueued
        ).toBe(false);
        expect(
          enforceContextBudget({
            ...input,
            contextInfo: { ...input.contextInfo, autoCompactPercentOverride: undefined },
          }).compactionEnqueued
        ).toBe(false);
        expect(enforceContextBudget(input).compactionEnqueued).toBe(true);
        expect(enqueue).toHaveBeenCalledWith(COMPACT_WITH_SUMMARY_LIMIT, true, {
          durable: true,
          prepend: true,
        });
      }
    }
  );
  it('enqueues a durable prepended /compact when the budget is exceeded', () => {
    const { input, enqueue, markCompactionTriggered } = enforcementHarness();
    const outcome = enforceContextBudget(input);
    expect(outcome.compactionEnqueued).toBe(true);
    expect(markCompactionTriggered).toHaveBeenCalledWith(900_000);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('enqueues a dormant /compact on a stopped queue for model-switch re-evaluation', () => {
    const { input, enqueue } = enforcementHarness({ queueRunning: false, reason: 'model-switch' });
    const outcome = enforceContextBudget(input);
    expect(outcome.compactionEnqueued).toBe(true);
    expect(enqueue).toHaveBeenCalledWith(COMPACT_WITH_SUMMARY_LIMIT, true, {
      durable: true,
      prepend: true,
    });
  });

  it.each([
    ['native provider', { providerId: 'anthropic' }],
    ['missing provider', { providerId: undefined }],
    ['limit recovery pending', { limitRecoveryPending: true }],
    ['user question outstanding', { processingStatus: 'waiting_for_input' }],
    ['queue shut down', { queueRunning: false }],
    ['cleared dead compaction', { clearedDeadCompaction: true }],
    ['outstanding compaction', { compactionOutstanding: true }],
    ['below threshold', { totalUsed: 50_000 }],
    ['cooldown active', { isCoolingDown: true }],
  ])('halts without enqueueing for %s', (_label, overrides) => {
    const { input, enqueue } = enforcementHarness(overrides);
    const outcome = enforceContextBudget(input);
    expect(outcome.compactionEnqueued).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('reevaluate-context-budget pipeline', () => {
  function reevaluationHarness(resolveModelInfo: () => Promise<unknown>) {
    const session = {
      id: 'reevaluation-session',
      config: { model: 'switched-model', provider: 'openrouter' },
    } as unknown as Session;
    const trackerInfo = {
      model: 'old-model',
      totalUsed: 950_000,
      totalCapacity: 2_000_000,
      percentUsed: 47,
      breakdown: {},
      isAutoCompactEnabled: false,
    } as unknown as ContextInfo;
    const liveTrackerInfo: { current: ContextInfo | null } = { current: trackerInfo };
    const enqueue = mock(async () => 'compact-id');
    const removePendingInternalCompactions = mock(() => 0);
    const clearEpoch = { value: 0 };
    const userInterruptEpoch = { value: 0 };
    const messageQueue = {
      enqueue,
      removePendingInternalCompactions,
      hasOutstandingInternalCompaction: mock(() => false),
      isRunning: mock(() => false),
      getClearEpoch: () => clearEpoch.value,
      getUserInterruptEpoch: () => userInterruptEpoch.value,
    };
    const contextTracker = {
      getContextInfo: () => liveTrackerInfo.current,
      isCoolingDown: mock(() => false),
      markCompactionTriggered: mock(() => {}),
      clearCompactionCooldown: mock(() => {}),
    };
    const stateManager = {
      getIsCompacting: mock(() => false),
      getState: mock(() => ({ phase: 'idle', status: 'idle' })),
    };
    const input: ContextBudgetReevaluationInput = {
      session,
      trackerInfo,
      resolveModelInfo: resolveModelInfo as ContextBudgetReevaluationInput['resolveModelInfo'],
      limitRecoveryPending: false,
      contextTracker: contextTracker as never,
      messageQueue: messageQueue as never,
      stateManager: stateManager as never,
      logger: new Logger('reevaluation-test'),
      queueClearEpochAtStart: messageQueue.getClearEpoch(),
      userInterruptEpochAtStart: messageQueue.getUserInterruptEpoch(),
    };
    return {
      input,
      enqueue,
      removePendingInternalCompactions,
      liveTrackerInfo,
      clearEpoch,
      userInterruptEpoch,
    };
  }

  it('enqueues a dormant compaction through the enforcement pipeline on a stopped queue', async () => {
    const { input, enqueue } = reevaluationHarness(async () => ({
      id: 'switched-model',
      contextWindow: 1_000_000,
    }));
    const outcome = await runContextBudgetReevaluation(input);
    expect(outcome.compactionEnqueued).toBe(true);
    expect(enqueue).toHaveBeenCalledWith(COMPACT_WITH_SUMMARY_LIMIT, true, {
      durable: true,
      prepend: true,
    });
  });

  it('halts when the model fence changes while the catalog resolves', async () => {
    const { input, enqueue } = reevaluationHarness(async () => {
      input.session.config.model = 'newer-switch';
      return { id: 'newer-switch', contextWindow: 1_000_000 };
    });
    const outcome = await runContextBudgetReevaluation(input);
    expect(outcome.compactionEnqueued).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('defers instead of deciding against stale capacity when the catalog is unresolved', async () => {
    const { input, enqueue, removePendingInternalCompactions } = reevaluationHarness(
      async () => null
    );
    const outcome = await runContextBudgetReevaluation(input);
    expect(outcome.compactionEnqueued).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
    expect(removePendingInternalCompactions).not.toHaveBeenCalled();
  });

  it('decides from tracker state at decision time, not from the call-time snapshot', async () => {
    const { input, enqueue, liveTrackerInfo } = reevaluationHarness(async () => {
      liveTrackerInfo.current = {
        model: 'old-model',
        totalUsed: 50_000,
        totalCapacity: 2_000_000,
        percentUsed: 2,
        breakdown: {},
        isAutoCompactEnabled: false,
      } as unknown as ContextInfo;
      return { id: 'switched-model', contextWindow: 1_000_000 };
    });
    const outcome = await runContextBudgetReevaluation(input);
    expect(outcome.compactionEnqueued).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('aborts when a user interrupt clears the queue during resolution', async () => {
    const { input, enqueue, removePendingInternalCompactions, clearEpoch } = reevaluationHarness(
      async () => {
        clearEpoch.value += 1;
        return { id: 'switched-model', contextWindow: 1_000_000 };
      }
    );
    const outcome = await runContextBudgetReevaluation(input);
    expect(outcome.compactionEnqueued).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
    expect(removePendingInternalCompactions).not.toHaveBeenCalled();
  });

  it('aborts when an empty-queue interrupt bumps the user-interrupt epoch during resolution', async () => {
    const { input, enqueue, removePendingInternalCompactions, userInterruptEpoch } =
      reevaluationHarness(async () => {
        userInterruptEpoch.value += 1;
        return { id: 'switched-model', contextWindow: 1_000_000 };
      });
    const outcome = await runContextBudgetReevaluation(input);
    expect(outcome.compactionEnqueued).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
    expect(removePendingInternalCompactions).not.toHaveBeenCalled();
  });
});

describe('enforceContextBudget at a natural turn end', () => {
  it.each(['neo', 'todoWorker'] as const)(
    'compacts %s only once above 150k on a fresh result',
    (role) => {
      const { input, enqueue } = enforcementHarness({
        providerId: 'anthropic',
        totalUsed: 150_000,
      });
      const end = { ...input, role, naturalTurnId: 'one' };
      expect(enforceContextBudget(end).compactionEnqueued).toBe(false);
      end.contextInfo.totalUsed = 190_000;
      for (const reason of ['event-tick', 'compact-boundary', 'model-switch'] as const)
        expect(enforceContextBudget({ ...end, reason }).compactionEnqueued).toBe(false);
      expect(enforceContextBudget({ ...end, modelInputWaiting: true }).compactionEnqueued).toBe(
        false
      );
      expect(enforceContextBudget({ ...end, naturalTurnId: undefined }).compactionEnqueued).toBe(
        false
      );
      expect(enforceContextBudget({ ...end, naturalTurnId: 'two' }).compactionEnqueued).toBe(true);
      expect(enforceContextBudget({ ...end, naturalTurnId: 'two' }).compactionEnqueued).toBe(false);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enforceContextBudget({ ...end, naturalTurnId: 'three' }).compactionEnqueued).toBe(
        true
      );
      expect(enqueue).toHaveBeenCalledTimes(2);
    }
  );

  it.each([
    [85_500, false],
    [85_501, true],
  ])('a 128k window at %i tokens compacts: %p', (totalUsed, compacts) => {
    const { input } = enforcementHarness({ totalCapacity: 128_000, totalUsed });
    expect(
      enforceContextBudget({ ...input, role: 'neo', naturalTurnId: 'small' }).compactionEnqueued
    ).toBe(compacts);
  });

  it('uses the limits saved for the model', () => {
    const { input } = enforcementHarness({ totalUsed: 190_000 });
    const end = { ...input, role: 'neo' as const, naturalTurnId: 'one' };
    expect(
      enforceContextBudget({ ...end, compaction: { turnEndTokens: 200_000 } }).compactionEnqueued
    ).toBe(false);
    expect(enforceContextBudget(end).compactionEnqueued).toBe(true);
  });

  it('leaves interrupted turns and ordinary chats alone', () => {
    const { input, enqueue } = enforcementHarness({
      processingStatus: 'interrupted',
      totalUsed: 190_000,
    });
    expect(
      enforceContextBudget({ ...input, role: 'neo', naturalTurnId: 'one' }).compactionEnqueued
    ).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
    const ordinary = enforcementHarness({ totalUsed: 190_000 });
    expect(enforceContextBudget(ordinary.input).compactionEnqueued).toBe(false);
  });
});
