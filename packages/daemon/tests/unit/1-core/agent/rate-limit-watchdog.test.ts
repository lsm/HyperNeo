import { AgentSession } from '../../../../src/lib/agent/agent-session';
import { bindGateway, type DbGateway } from '../../../../src/storage/db-gateway/db-gateway';
import type { Database } from '../../../../src/storage/sqlite-compat';
import { beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import type { FallbackModelEntry, ModelLimit } from '@hyperneo/shared';
import {
  BACKOFF_JITTER,
  BACKOFF_LADDER_MS,
  MAX_RESET_HORIZON_MS,
  RESET_BUFFER_MS,
} from '../../../../src/lib/agent/fallback-recovery';
import type { ProcessingStateManager } from '../../../../src/lib/agent/processing-state-manager';
import {
  RateLimitWatchdog,
  type RateLimitRetryCallback,
  type RateLimitWatchdogDeps,
} from '../../../../src/lib/agent/rate-limit-watchdog';

type Msg = { uuid: string; content: string };

function createMockStateManager(): ProcessingStateManager {
  return {
    getState: mock(() => ({ status: 'idle' })),
    setIdle: mock(async () => {}),
    setRateLimitCooldown: mock(async () => {}),
    setProcessing: mock(async () => {}),
    setQueued: mock(async () => {}),
    setInterrupted: mock(async () => {}),
    setWaitingForInput: mock(async () => {}),
    setCompacting: mock(async () => {}),
    updatePhase: mock(async () => {}),
    detectPhaseFromMessage: mock(async () => {}),
    isProcessing: mock(() => false),
    isIdle: mock(() => true),
    isWaitingForInput: mock(() => false),
    getPendingQuestion: mock(() => null),
    updateQuestionDraft: mock(async () => {}),
    setOnIdleCallback: mock(() => {}),
    restoreFromDatabase: mock(() => {}),
    getIsCompacting: mock(() => false),
  } as unknown as ProcessingStateManager;
}

interface MockDepsOptions {
  chain?: FallbackModelEntry[];
  current?: { provider: string; model: string };
  available?: (e: FallbackModelEntry) => boolean;
  switchSucceeds?: boolean | ((e: FallbackModelEntry) => boolean);
}

function createMockDeps(opts: MockDepsOptions = {}): {
  deps: RateLimitWatchdogDeps;
  setModel: (provider: string, model: string) => void;
  switchAndRetry: ReturnType<typeof mock>;
  notifyPause: ReturnType<typeof mock>;
  notifyResume: ReturnType<typeof mock>;
} {
  let current = opts.current ?? { provider: 'anthropic', model: 'claude-sonnet-4-5' };
  const switchAndRetry = mock(async (_msg: Msg | null, entry: FallbackModelEntry) => {
    current = { provider: entry.provider, model: entry.model };
    return typeof opts.switchSucceeds === 'function'
      ? opts.switchSucceeds(entry)
      : (opts.switchSucceeds ?? true);
  });
  const notifyPause = mock((_payload: unknown) => {});
  const notifyResume = mock(() => {});
  const deps: RateLimitWatchdogDeps = {
    getCurrentModel: () => current,
    resolveChain: () => opts.chain ?? [],
    isEntryAvailable: async (e) => (opts.available ? opts.available(e) : true),
    switchAndRetry,
    notifyPause,
    notifyResume,
  };
  return {
    deps,
    setModel: (p, m) => (current = { provider: p, model: m }),
    switchAndRetry,
    notifyPause,
    notifyResume,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('RateLimitWatchdog', () => {
  let stateManager: ProcessingStateManager;

  beforeEach(() => {
    stateManager = createMockStateManager();
  });

  describe('getState', () => {
    it('returns idle state initially', () => {
      const { deps } = createMockDeps();
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const state = watchdog.getState();
      expect(state.status).toBe('idle');
      expect(state.retryCount).toBe(0);
      expect(state.maxRetries).toBe(3);
      expect(state.retryAt).toBeNull();
      expect(state.lastUserMessage).toBeNull();
      expect(state.triedEntries).toEqual([]);
      expect(state.fallbackPending).toBe(false);
    });

    it('defaults maxAutoRetries to the full backoff ladder length (every step reachable)', () => {
      const { deps } = createMockDeps();
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      expect(watchdog.getState().maxRetries).toBe(BACKOFF_LADDER_MS.length);
    });
  });

  describe('Phase B — cooldown (chain empty)', () => {
    it('schedules a backoff-ladder cooldown and sets rate_limit_cooldown state', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const result = await watchdog.scheduleRetry('429 rate limit', {
        uuid: 'm1',
        content: 'hi',
      });
      expect(result).toBe(true);
      expect(stateManager.setRateLimitCooldown).toHaveBeenCalledTimes(1);
      expect(watchdog.getState().status).toBe('cooldown');
      expect(watchdog.getState().retryCount).toBe(1);
      expect(watchdog.getState().lastUserMessage).toEqual({ uuid: 'm1', content: 'hi' });
      expect(notifyPause).toHaveBeenCalledTimes(1);
      expect(notifyPause.mock.calls[0][0]).toMatchObject({ kind: 'rate_limit' });
      watchdog.cancel();
    });

    it('schedules a cooldown at a parsed reset time without bumping retryCount (free wait)', async () => {
      const reset = Date.now() + 5 * 60 * 60 * 1000;
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const result = await watchdog.scheduleRetry(
        `限额将在 ${new Date(reset)
          .toISOString()
          .replace('T', ' ')
          .replace(/\.\d+Z$/, '')} 重置`,
        { uuid: 'm1', content: 'hi' }
      );
      expect(result).toBe(true);
      expect(watchdog.getState().retryCount).toBe(0);
      const cooldownArgs = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock
        .calls[0][0];
      expect(cooldownArgs.retryAt).toBeGreaterThan(Date.now());
      expect(notifyPause.mock.calls[0][0]).toMatchObject({ kind: 'usage_limit' });
      watchdog.cancel();
    });

    it('returns false when lastUserMessage is null', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const result = await watchdog.scheduleRetry('429', null);
      expect(result).toBe(false);
      expect(watchdog.getState().status).toBe('idle');
      expect(watchdog.isPending()).toBe(false);
    });

    it('returns false when max cooldown retries exceeded', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 2 });
      const msg = { uuid: 'm1', content: 'x' };
      await watchdog.scheduleRetry('429', msg);
      await watchdog.scheduleRetry('429', msg);
      const result = await watchdog.scheduleRetry('429', msg);
      expect(result).toBe(false);
      expect(watchdog.getState().retryCount).toBe(2);
      watchdog.clearPendingCooldown();
    });

    it('a parsed-reset wait bypasses the maxAutoRetries budget (free wait)', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 2 });
      const msg = { uuid: 'm1', content: 'x' };
      await watchdog.scheduleRetry('429', msg);
      await watchdog.scheduleRetry('429', msg);
      expect(watchdog.getState().retryCount).toBe(2);

      const resetIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const result = await watchdog.scheduleRetry(`resets ${resetIso}`, msg);
      expect(result).toBe(true);
      expect(watchdog.getState().retryCount).toBe(2);
      watchdog.cancel();
    });

    it('notifyPause resetAt carries the 30s buffer over the parsed reset time', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const resetAt = Math.floor((Date.now() + 60 * 60 * 1000) / 1000) * 1000;
      const resetIso = new Date(resetAt).toISOString();
      await watchdog.scheduleRetry(`resets ${resetIso}`, { uuid: 'm1', content: 'x' });
      const payload = notifyPause.mock.calls[0][0] as { resetAt?: number };
      expect(payload.resetAt).toBe(resetAt + RESET_BUFFER_MS);
      watchdog.cancel();
    });

    it('increments retryCount only on (non-free) backoff steps', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 5 });
      const msg = { uuid: 'm1', content: 'x' };
      await watchdog.scheduleRetry('429', msg);
      expect(watchdog.getState().retryCount).toBe(1);
      await watchdog.scheduleRetry('429', msg);
      expect(watchdog.getState().retryCount).toBe(2);
      watchdog.clearPendingCooldown();
    });
  });

  describe('structured limit hints', () => {
    it('prefers a hinted reset time over the backoff ladder and reports the hinted kind', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const resetAt = Date.now() + 2 * 60 * 60 * 1000;
      const result = await watchdog.scheduleRetry(
        '429',
        { uuid: 'm1', content: 'x' },
        { resetAtMs: resetAt, kind: 'usage_limit' }
      );
      expect(result).toBe(true);
      expect(notifyPause.mock.calls[0][0]).toMatchObject({
        kind: 'usage_limit',
        resetAt: resetAt + RESET_BUFFER_MS,
      });
      const cooldownArgs = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock
        .calls[0][0];
      expect(cooldownArgs.retryAt).toBe(resetAt + RESET_BUFFER_MS);
      expect(watchdog.getState().retryCount).toBe(0);
      watchdog.cancel();
    });

    it('ignores a stale (past) hinted reset and falls back to the backoff ladder', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const result = await watchdog.scheduleRetry(
        '429',
        { uuid: 'm1', content: 'x' },
        { resetAtMs: Date.now() - 1000, kind: 'usage_limit' }
      );
      expect(result).toBe(true);
      expect(notifyPause.mock.calls[0][0]).toMatchObject({ kind: 'usage_limit' });
      expect(watchdog.getState().retryCount).toBe(1);
      watchdog.cancel();
    });

    it('free-waits on a hinted weekly-scale reset even with a zero retry budget', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 0 });
      const resetAt = Date.now() + 5 * 24 * 60 * 60 * 1000;
      const result = await watchdog.scheduleRetry(
        '429',
        { uuid: 'm1', content: 'x' },
        {
          resetAtMs: resetAt,
          kind: 'usage_limit',
        }
      );
      expect(result).toBe(true);
      expect(watchdog.getState().retryCount).toBe(0);
      watchdog.cancel();
    });

    it('retains the hint across fallback re-entries within one episode', async () => {
      const A: FallbackModelEntry = { provider: 'p2', model: 'm2' };
      const { deps, notifyPause } = createMockDeps({ chain: [A], switchSucceeds: false });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const resetAt = Date.now() + 90 * 60 * 1000;
      const result = await watchdog.scheduleRetry(
        '429',
        { uuid: 'm1', content: 'x' },
        { resetAtMs: resetAt, kind: 'usage_limit' }
      );
      expect(result).toBe(true);
      await flush();
      expect(notifyPause).toHaveBeenCalledTimes(1);
      expect(notifyPause.mock.calls[0][0]).toMatchObject({
        kind: 'usage_limit',
        resetAt: resetAt + RESET_BUFFER_MS,
      });
      watchdog.cancel();
    });

    it('clears the hint when the episode turns over to a new user message', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      await watchdog.scheduleRetry(
        '429',
        { uuid: 'm1', content: 'x' },
        { resetAtMs: Date.now() + 60 * 60 * 1000, kind: 'usage_limit' }
      );
      await watchdog.scheduleRetry('429', { uuid: 'm2', content: 'y' });
      const payload = notifyPause.mock.calls[1][0] as { kind: string; resetAt?: number };
      expect(payload.kind).toBe('rate_limit');
      expect(payload.resetAt === undefined || payload.resetAt < Date.now() + 60 * 60 * 1000).toBe(
        true
      );
      watchdog.cancel();
    });
  });

  describe('billing-terminal limits (fallback only, never ladder)', () => {
    it('returns false with no cooldown when the chain is empty', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const result = await watchdog.scheduleRetry(
        "403 You've reached your usage limit for this billing cycle",
        { uuid: 'm1', content: 'x' },
        { billingTerminal: true, kind: 'usage_limit' }
      );
      expect(result).toBe(false);
      expect(stateManager.setRateLimitCooldown).not.toHaveBeenCalled();
      expect(notifyPause).not.toHaveBeenCalled();
    });

    it('still switches to a fallback when one is available', async () => {
      const A: FallbackModelEntry = { provider: 'minimax', model: 'abab6.5' };
      const { deps, switchAndRetry } = createMockDeps({ chain: [A] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const result = await watchdog.scheduleRetry(
        "403 You've reached your usage limit for this billing cycle",
        { uuid: 'm1', content: 'x' },
        { billingTerminal: true, kind: 'usage_limit' }
      );
      expect(result).toBe(true);
      await flush();
      expect(switchAndRetry).toHaveBeenCalledTimes(1);
      expect(stateManager.setRateLimitCooldown).not.toHaveBeenCalled();
    });

    it('surfaces a manual-retry pause instead of a ladder cooldown when a billing fallback switch fails', async () => {
      const A: FallbackModelEntry = { provider: 'minimax', model: 'abab6.5' };
      const { deps, notifyPause } = createMockDeps({ chain: [A], switchSucceeds: false });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      await watchdog.scheduleRetry(
        "403 You've reached your usage limit for this billing cycle",
        { uuid: 'm1', content: 'x' },
        { billingTerminal: true, kind: 'usage_limit' }
      );
      await flush();
      await flush();
      const cooldownCalls = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock
        .calls;
      expect(cooldownCalls).toHaveLength(1);
      const [cooldownState] = cooldownCalls[0] as [{ retryAt: number; manualRetry?: boolean }];
      expect(cooldownState.retryAt).toBeLessThanOrEqual(Date.now());
      expect(cooldownState.manualRetry).toBe(true);
      expect(notifyPause).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'usage_limit', reason: 'billing-terminal' })
      );
      expect(watchdog.getState().status).toBe('idle');
      expect(watchdog.getState().retryAt).toBeNull();
      expect(watchdog.isRecoveryPending()).toBe(true);
      expect(watchdog.isManualRecoveryPause()).toBe(true);
      expect(watchdog.retryNow()).toBe(true);
      await flush();
      expect(watchdog.isRecoveryPending()).toBe(false);
    });

    it('does not publish a stale billing pause when the episode is cancelled mid-write', async () => {
      const A: FallbackModelEntry = { provider: 'minimax', model: 'abab6.5' };
      let releaseWrite: (() => void) | undefined;
      const writeGate = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      stateManager.setRateLimitCooldown = mock(async () => {
        await writeGate;
      });
      const { deps, notifyPause } = createMockDeps({ chain: [A], switchSucceeds: false });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      await watchdog.scheduleRetry(
        "403 You've reached your usage limit for this billing cycle",
        { uuid: 'm1', content: 'x' },
        { billingTerminal: true, kind: 'usage_limit' }
      );
      await flush();
      await flush();
      watchdog.cancel(false);
      releaseWrite?.();
      await flush();
      await flush();
      expect(notifyPause).not.toHaveBeenCalled();
    });
  });

  describe('retry-in-flight recovery state', () => {
    it('keeps isRecoveryPending true while the retry callback is running', async () => {
      const { deps } = createMockDeps();
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 9 });
      let releaseRetry: (() => void) | undefined;
      const retryGate = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      watchdog.setRetryCallback(async () => {
        await retryGate;
        return true;
      });

      await watchdog.scheduleRetry('429 rate limit', { uuid: 'm1', content: 'hi' });
      expect(watchdog.retryNow()).toBe(true);
      expect(watchdog.isRecoveryPending()).toBe(true);

      releaseRetry?.();
      await flush();
      await flush();
      expect(watchdog.isRecoveryPending()).toBe(false);
    });

    it('keeps isRecoveryPending true while the immediate fallback switch is starting the retry', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-4.6' };
      let releaseSwitch: (() => void) | undefined;
      const switchGate = new Promise<void>((resolve) => {
        releaseSwitch = resolve;
      });
      const { deps } = createMockDeps({ chain: [A] });
      const gatedSwitch = mock(async () => {
        watchdog.clearPendingCooldown();
        await switchGate;
        return true;
      });
      deps.switchAndRetry = gatedSwitch as unknown as typeof deps.switchAndRetry;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 9 });

      await watchdog.scheduleRetry('429 rate limit', { uuid: 'm1', content: 'hi' });
      await flush();
      expect(gatedSwitch).toHaveBeenCalledTimes(1);
      expect(watchdog.isRecoveryPending()).toBe(true);

      releaseSwitch?.();
      await flush();
      await flush();
      expect(watchdog.isRecoveryPending()).toBe(false);
    });
  });

  describe('post-await write fencing for superseded episodes', () => {
    it('does not write triedKeys when the episode is superseded during current-model resolution', async () => {
      let resolveModel!: () => void;
      const { deps } = createMockDeps({ chain: [] });
      deps.resolveModelId = (_p: string, _model: string) =>
        new Promise<string>((r) => {
          resolveModel = () => r('claude-sonnet-4-5');
        });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const pending = watchdog.scheduleRetry('429', { uuid: 'm1', content: 'x' });
      await flush();
      watchdog.cancel();
      resolveModel();
      const result = await pending;
      await flush();
      expect(result).toBe(true);
      expect(watchdog.getState().triedEntries).toEqual([]);
      expect(watchdog.getState().fallbackChain).toBeNull();
      expect(watchdog.getState().retryCount).toBe(0);
    });

    it('does not write the fallback chain when the episode is superseded during chain resolution', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-a' };
      let resolveChain!: () => void;
      const { deps } = createMockDeps({ chain: [A] });
      deps.resolveChain = () =>
        new Promise<FallbackModelEntry[]>((r) => {
          resolveChain = () => r([A]);
        });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const pending = watchdog.scheduleRetry('429', { uuid: 'm1', content: 'x' });
      await flush();
      watchdog.cancel();
      resolveChain();
      const result = await pending;
      await flush();
      expect(result).toBe(true);
      expect(watchdog.getState().fallbackChain).toBeNull();
      expect(watchdog.isPending()).toBe(false);
    });

    it('does not charge retryCount when the episode is superseded during the availability scan', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-a' };
      let releaseAvailability!: () => void;
      const { deps } = createMockDeps({ chain: [A], available: () => false });
      deps.isEntryAvailable = () =>
        new Promise<boolean>((resolve) => {
          releaseAvailability = () => resolve(false);
        });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const pending = watchdog.scheduleRetry('429', { uuid: 'm1', content: 'x' });
      await flush();
      watchdog.cancel();
      releaseAvailability();
      const result = await pending;
      await flush();
      expect(result).toBe(true);
      expect(watchdog.getState().retryCount).toBe(0);
    });

    it("a superseded cooldown retry's finalizer does not clear the successor's in-flight flag", async () => {
      const resolvers: Array<(ok: boolean) => void> = [];
      const retryCallback = mock(
        () =>
          new Promise<boolean>((resolve) => {
            resolvers.push(resolve);
          })
      );
      const { deps } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      watchdog.setRetryCallback(retryCallback);

      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'x' });
      expect(watchdog.retryNow()).toBe(true);
      await flush();
      expect(resolvers.length).toBe(1);

      watchdog.cancel();
      await watchdog.scheduleRetry('429', { uuid: 'm2', content: 'y' });
      expect(watchdog.retryNow()).toBe(true);
      await flush();
      expect(resolvers.length).toBe(2);
      expect(watchdog.isRecoveryPending()).toBe(true);

      resolvers[0]?.(true);
      await flush();
      await flush();
      expect(watchdog.isRecoveryPending()).toBe(true);

      resolvers[1]?.(true);
      await flush();
      await flush();
      expect(watchdog.isRecoveryPending()).toBe(false);
    });

    it("a superseded fallback switch's finalizer does not clear the successor's pending switch", async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-a' };
      const resolvers: Array<(ok: boolean) => void> = [];
      const switchAndRetry = mock(
        () =>
          new Promise<boolean>((resolve) => {
            resolvers.push(resolve);
          })
      );
      const { deps } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
      });
      deps.switchAndRetry = switchAndRetry as unknown as typeof deps.switchAndRetry;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);

      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'x' });
      await flush();
      expect(resolvers.length).toBe(1);

      watchdog.cancel();
      await watchdog.scheduleRetry('429', { uuid: 'm2', content: 'y' });
      await flush();
      expect(resolvers.length).toBe(2);
      expect(watchdog.getState().fallbackPending).toBe(true);
      expect(watchdog.isRecoveryPending()).toBe(true);

      resolvers[0]?.(true);
      await flush();
      await flush();
      expect(watchdog.getState().fallbackPending).toBe(true);
      expect(watchdog.isRecoveryPending()).toBe(true);

      resolvers[1]?.(true);
      await flush();
      await flush();
      expect(watchdog.getState().fallbackPending).toBe(false);
      expect(watchdog.isRecoveryPending()).toBe(false);
    });

    it('clears the in-flight flag when a cancelled retry settles without a successor', async () => {
      const { deps } = createMockDeps({ chain: [] });
      let releaseRetry: (() => void) | undefined;
      const retryGate = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      watchdog.setRetryCallback(async () => {
        await retryGate;
        return true;
      });
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'x' });
      expect(watchdog.retryNow()).toBe(true);
      watchdog.cancel();
      releaseRetry?.();
      await flush();
      await flush();
      expect(watchdog.isRecoveryPending()).toBe(false);
    });
  });

  describe('LLM refinement of unparseable limits', () => {
    it('re-arms the cooldown at the LLM-provided reset when the ladder was armed', async () => {
      const resetAt = Date.now() + 2 * 60 * 60 * 1000;
      const classify = mock(async () => ({
        resetAtMs: resetAt,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('firewall throttled, no timestamps in body', {
        uuid: 'm1',
        content: 'x',
      });
      await flush();
      await flush();

      expect(classify).toHaveBeenCalledTimes(1);
      const calls = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[1][0].retryAt).toBe(resetAt + RESET_BUFFER_MS);
      expect(notifyPause.mock.calls[1][0]).toMatchObject({
        kind: 'usage_limit',
        resetAt: resetAt + RESET_BUFFER_MS,
      });
      watchdog.cancel();
    });

    it('aborts the refined cooldown when the query generation moved during classification (B5e)', async () => {
      const resetAt = Date.now() + 2 * 60 * 60 * 1000;
      let resolveClassification!: (value: {
        resetAtMs: number | null;
        kind: 'usage_limit' | null;
        notALimit: boolean;
      }) => void;
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      let queryGeneration = 3;
      deps.getQueryGeneration = () => queryGeneration;
      deps.classifyUnknownLimit = () =>
        new Promise((resolve) => {
          resolveClassification = () =>
            resolve({ resetAtMs: resetAt, kind: 'usage_limit', notALimit: false });
        });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry(
        'firewall throttled, no timestamps in body',
        {
          uuid: 'm1',
          content: 'x',
        },
        undefined,
        3
      );
      queryGeneration = 9;
      resolveClassification({ resetAtMs: resetAt, kind: 'usage_limit', notALimit: false });
      await flush();
      await flush();

      expect(notifyPause).toHaveBeenCalledTimes(1);
      const staleCalls = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls;
      expect(staleCalls).toHaveLength(1);
      watchdog.cancel();
    });

    it('does not re-arm when the LLM says the error is not a limit', async () => {
      const classify = mock(async () => ({
        resetAtMs: null,
        kind: null,
        notALimit: true,
      }));
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('upstream hiccup', { uuid: 'm1', content: 'x' });
      await flush();
      await flush();

      expect(classify).toHaveBeenCalledTimes(1);
      expect(notifyPause).toHaveBeenCalledTimes(1);
      watchdog.cancel();
    });

    it('skips refinement when a parsed reset already scheduled the cooldown', async () => {
      const classify = mock(async () => ({
        resetAtMs: Date.now() + 60 * 60 * 1000,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      const resetIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      await watchdog.scheduleRetry(`resets ${resetIso}`, { uuid: 'm1', content: 'x' });
      await flush();

      expect(classify).not.toHaveBeenCalled();
      watchdog.cancel();
    });

    it('does not re-arm after the episode is cancelled mid-lookup', async () => {
      let resolveClassify: (value: {
        resetAtMs: number;
        kind: 'usage_limit';
        notALimit: false;
      }) => void = () => {};
      const classify = mock(
        () =>
          new Promise((resolve) => {
            resolveClassify = resolve;
          })
      );
      const { deps } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify as unknown as ReturnType<typeof mock>;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      watchdog.cancel();
      resolveClassify({
        resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
        kind: 'usage_limit',
        notALimit: false,
      });
      await flush();
      await flush();

      expect(
        (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls
      ).toHaveLength(1);
    });

    it('clears the ladder timer when the refined reset re-arms the cooldown', async () => {
      let resolveClassify: (value: {
        resetAtMs: number;
        kind: 'usage_limit';
        notALimit: false;
      }) => void = () => {};
      const classify = mock(
        () =>
          new Promise((resolve) => {
            resolveClassify = resolve;
          })
      );
      const { deps } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify as unknown as ReturnType<typeof mock>;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const realClearTimeout = globalThis.clearTimeout;
      const clearedHandles: unknown[] = [];
      globalThis.clearTimeout = ((handle: unknown) => {
        clearedHandles.push(handle);
        return realClearTimeout(handle as Parameters<typeof clearTimeout>[0]);
      }) as typeof clearTimeout;

      try {
        await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
        const ladderTimer = (watchdog as unknown as { cooldownTimer: unknown }).cooldownTimer;
        expect(ladderTimer).not.toBeNull();

        resolveClassify({
          resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
          kind: 'usage_limit',
          notALimit: false,
        });
        await flush();
        await flush();

        const refinedTimer = (watchdog as unknown as { cooldownTimer: unknown }).cooldownTimer;
        expect(refinedTimer).not.toBeNull();
        expect(refinedTimer).not.toBe(ladderTimer);
        expect(clearedHandles).toContain(ladderTimer);
      } finally {
        globalThis.clearTimeout = realClearTimeout;
        watchdog.cancel();
      }
    });

    it('refunds the ladder charge when refinement converts to a free wait', async () => {
      const resetAt = Date.now() + 2 * 60 * 60 * 1000;
      const classify = mock(async () => ({
        resetAtMs: resetAt,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('firewall throttled, no timestamps in body', {
        uuid: 'm1',
        content: 'x',
      });
      await flush();
      await flush();

      expect(watchdog.getState().retryCount).toBe(0);
      watchdog.cancel();
    });

    it('keeps the ladder charge visible until the refined cooldown owns, but persists the refund', async () => {
      const classify = mock(async () => ({
        resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const originalSet = stateManager.setRateLimitCooldown as ReturnType<typeof mock>;
      let releaseStateWrite: () => void = () => {};
      const writeGate = new Promise<void>((resolve) => {
        releaseStateWrite = resolve;
      });
      let stateWrites = 0;
      (stateManager as unknown as { setRateLimitCooldown: unknown }).setRateLimitCooldown = mock(
        async (payload: unknown) => {
          stateWrites += 1;
          if (stateWrites === 2) await writeGate;
          return originalSet(payload);
        }
      );
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      expect(watchdog.getState().retryCount).toBe(1);

      releaseStateWrite();
      await flush();
      await flush();

      expect(
        (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls[1][0]
      ).toMatchObject({ retryCount: 0 });
      expect(watchdog.getState().retryCount).toBe(0);
      watchdog.cancel();
    });

    it('does not overwrite a newer cooldown armed while classification is in flight', async () => {
      let resolveClassify: (value: {
        resetAtMs: number;
        kind: 'usage_limit';
        notALimit: false;
      }) => void = () => {};
      const classify = mock(
        () =>
          new Promise((resolve) => {
            resolveClassify = resolve;
          })
      );
      const { deps } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify as unknown as ReturnType<typeof mock>;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      expect(watchdog.retryNow()).toBe(true);
      await flush();

      resolveClassify({
        resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
        kind: 'usage_limit',
        notALimit: false,
      });
      await flush();
      await flush();

      expect(
        (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls
      ).toHaveLength(1);
    });

    it('keeps a newer hint supplied while the refinement write was pending', async () => {
      const classify = mock(async () => ({
        resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const originalSet = stateManager.setRateLimitCooldown as ReturnType<typeof mock>;
      let releaseStateWrite: () => void = () => {};
      const writeGate = new Promise<void>((resolve) => {
        releaseStateWrite = resolve;
      });
      let stateWrites = 0;
      (stateManager as unknown as { setRateLimitCooldown: unknown }).setRateLimitCooldown = mock(
        async (payload: unknown) => {
          stateWrites += 1;
          if (stateWrites === 2) await writeGate;
          return originalSet(payload);
        }
      );
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      const newerHint = {
        kind: 'usage_limit' as const,
        resetAtMs: Date.now() + 3 * 60 * 60 * 1000,
      };
      (watchdog as unknown as { lastHint: unknown }).lastHint = newerHint;
      releaseStateWrite();
      await flush();
      await flush();

      expect((watchdog as unknown as { lastHint: unknown }).lastHint).toBe(newerHint);
      watchdog.cancel();
    });

    it('does not clobber a newer cooldown taken during the refinement state write', async () => {
      const classify = mock(async () => ({
        resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const originalSet = stateManager.setRateLimitCooldown as ReturnType<typeof mock>;
      let releaseStateWrite: () => void = () => {};
      const writeGate = new Promise<void>((resolve) => {
        releaseStateWrite = resolve;
      });
      let stateWrites = 0;
      (stateManager as unknown as { setRateLimitCooldown: unknown }).setRateLimitCooldown = mock(
        async (payload: unknown) => {
          stateWrites += 1;
          if (stateWrites === 2) await writeGate;
          return originalSet(payload);
        }
      );
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      watchdog.retryNow();
      releaseStateWrite();
      await flush();
      await flush();

      expect(notifyPause).toHaveBeenCalledTimes(1);
      expect((watchdog as unknown as { cooldownTimer: unknown }).cooldownTimer).toBeNull();
      expect(watchdog.getState().retryCount).toBe(1);
    });

    it('restores the persisted state of a newer cooldown after a stale refinement write', async () => {
      const classify = mock(async () => ({
        resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const originalSet = stateManager.setRateLimitCooldown as ReturnType<typeof mock>;
      let releaseStateWrite: () => void = () => {};
      const writeGate = new Promise<void>((resolve) => {
        releaseStateWrite = resolve;
      });
      let stateWrites = 0;
      (stateManager as unknown as { setRateLimitCooldown: unknown }).setRateLimitCooldown = mock(
        async (payload: unknown) => {
          stateWrites += 1;
          if (stateWrites === 2) await writeGate;
          return originalSet(payload);
        }
      );
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      await flush();
      await watchdog.scheduleRetry('throttled by proxy again', { uuid: 'm1', content: 'x' });
      await flush();
      releaseStateWrite();
      await flush();
      await flush();

      const writes = originalSet.mock.calls;
      expect(notifyPause.mock.calls.length).toBeGreaterThanOrEqual(2);
      const stalePayload = writes[0][0] as { retryAt: number };
      const lastPayload = writes[writes.length - 1][0] as { retryAt: number };
      const ownerRetryAt = (watchdog as unknown as { currentRetryAt: number | null })
        .currentRetryAt;
      expect(ownerRetryAt).not.toBeNull();
      expect(lastPayload.retryAt).toBe(ownerRetryAt);
      expect(lastPayload.retryAt).not.toBe(stalePayload.retryAt);
      expect((watchdog as unknown as { cooldownTimer: unknown }).cooldownTimer).not.toBeNull();
      expect(watchdog.getState().limitKind).not.toBe('usage_limit');
      watchdog.cancel();
    });

    it('persists an expired cooldown when ownership was lost to a retry with no live timer', async () => {
      const classify = mock(async () => ({
        resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const originalSet = stateManager.setRateLimitCooldown as ReturnType<typeof mock>;
      let releaseStateWrite: () => void = () => {};
      const writeGate = new Promise<void>((resolve) => {
        releaseStateWrite = resolve;
      });
      let stateWrites = 0;
      (stateManager as unknown as { setRateLimitCooldown: unknown }).setRateLimitCooldown = mock(
        async (payload: unknown) => {
          stateWrites += 1;
          if (stateWrites === 2) await writeGate;
          return originalSet(payload);
        }
      );
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      await flush();
      watchdog.retryNow();
      releaseStateWrite();
      await flush();
      await flush();

      const lastPayload = originalSet.mock.calls[originalSet.mock.calls.length - 1][0] as {
        retryAt: number;
      };
      expect(lastPayload.retryAt).toBeLessThanOrEqual(Date.now());
      watchdog.cancel();
    });

    it('reconciles persisted state and hint when the refined write throws', async () => {
      const classify = mock(async () => ({
        resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const originalSet = stateManager.setRateLimitCooldown as ReturnType<typeof mock>;
      let stateWrites = 0;
      (stateManager as unknown as { setRateLimitCooldown: unknown }).setRateLimitCooldown = mock(
        async (payload: unknown) => {
          stateWrites += 1;
          if (stateWrites === 2) {
            throw new Error('publish rejected after persist');
          }
          return originalSet(payload);
        }
      );
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      await flush();
      await flush();

      const writes = originalSet.mock.calls;
      const lastPayload = writes[writes.length - 1][0] as { retryAt: number };
      const ownerRetryAt = (watchdog as unknown as { currentRetryAt: number | null })
        .currentRetryAt;
      expect(ownerRetryAt).not.toBeNull();
      expect(lastPayload.retryAt).toBe(ownerRetryAt);
      expect(watchdog.getState().retryCount).toBe(1);
      watchdog.cancel();
    });

    it('refines a newer cooldown even while an older refinement is in flight', async () => {
      const classifyCalls: string[] = [];
      let releaseAll: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        releaseAll = resolve;
      });
      const classify = mock(() => {
        return new Promise<{ resetAtMs: number; kind: 'usage_limit'; notALimit: boolean }>(
          (resolve) => {
            void gate.then(() =>
              resolve({
                resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
                kind: 'usage_limit',
                notALimit: false,
              })
            );
          }
        ).then((value) => {
          return value;
        });
      });
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = async (rawText: string) => {
        classifyCalls.push(rawText);
        return classify() as Promise<{
          resetAtMs: number;
          kind: 'usage_limit';
          notALimit: boolean;
        }>;
      };
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      await watchdog.scheduleRetry('throttled by proxy again', { uuid: 'm1', content: 'x' });
      await flush();

      expect(classifyCalls).toEqual(['throttled by waf', 'throttled by proxy again']);

      releaseAll?.();
      await flush();
      await flush();
      await flush();

      expect(notifyPause.mock.calls.length).toBeGreaterThanOrEqual(3);
      watchdog.cancel();
    });

    it('does not start refinement when the scheduling call lost ownership', async () => {
      const classify = mock(async () => ({
        resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const originalSet = stateManager.setRateLimitCooldown as ReturnType<typeof mock>;
      let releaseFirstWrite: () => void = () => {};
      const writeGate = new Promise<void>((resolve) => {
        releaseFirstWrite = resolve;
      });
      let stateWrites = 0;
      (stateManager as unknown as { setRateLimitCooldown: unknown }).setRateLimitCooldown = mock(
        async (payload: unknown) => {
          stateWrites += 1;
          if (stateWrites === 1) await writeGate;
          return originalSet(payload);
        }
      );
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      const first = watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      await watchdog.scheduleRetry('throttled by proxy again', { uuid: 'm1', content: 'x' });
      await flush();
      releaseFirstWrite();
      await first;
      await flush();
      await flush();

      expect(classify.mock.calls.map((c) => c[0])).toEqual(['throttled by proxy again']);
      watchdog.cancel();
    });
  });

  describe('Phase A — immediate fallback switch', () => {
    const A: FallbackModelEntry = { provider: 'glm', model: 'glm-4.6' };
    const B: FallbackModelEntry = { provider: 'minimax', model: 'abab6.5' };

    it('records when the limited model can run again, and forgets it on request', async () => {
      const { deps } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
      });
      const saved: Record<string, ModelLimit>[] = [];
      deps.persistModelLimits = (limits) => {
        saved.push(limits);
      };
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const resetAtMs = Date.now() + 60 * 60 * 1000;
      await watchdog.scheduleRetry('usage limit', { uuid: 'm1', content: 'hi' }, { resetAtMs });
      await flush();
      expect(watchdog.getState().modelLimits).toEqual({
        'anthropic/sonnet': { until: resetAtMs, fallback: 'glm/glm-4.6' },
      });
      await watchdog.forgetModelLimits();
      expect(watchdog.getState().modelLimits).toEqual({});
      expect(saved).toEqual([
        { 'anthropic/sonnet': { until: resetAtMs, fallback: 'glm/glm-4.6' } },
        {},
      ]);
    });

    it('starts from the limits a previous run saved', () => {
      const { deps } = createMockDeps();
      deps.initialModelLimits = { 'anthropic/sonnet': { until: 42, fallback: 'glm/glm-4.6' } };
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      expect(watchdog.getState().modelLimits).toEqual({
        'anthropic/sonnet': { until: 42, fallback: 'glm/glm-4.6' },
      });
    });

    it('assumes the first backoff step when the limit names no reset time', async () => {
      const { deps } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const before = Date.now();
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      const until = watchdog.getState().modelLimits['anthropic/sonnet'].until;
      expect(until).toBeGreaterThanOrEqual(before + BACKOFF_LADDER_MS[0]);
      expect(until).toBeLessThanOrEqual(Date.now() + BACKOFF_LADDER_MS[0]);
    });

    it('switches to the next available fallback and retries without a cooldown', async () => {
      const { deps, switchAndRetry } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A, B],
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const result = await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(result).toBe(true);
      await flush();
      expect(switchAndRetry).toHaveBeenCalledTimes(1);
      expect(switchAndRetry.mock.calls[0][1]).toEqual(A);
      expect(stateManager.setRateLimitCooldown).not.toHaveBeenCalled();
      expect(watchdog.getState().retryCount).toBe(0);
      expect(watchdog.getState().triedEntries).toContain('anthropic/sonnet');
    });

    it('skips unavailable entries', async () => {
      const { deps, switchAndRetry } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A, B],
        available: (e) => e !== A,
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      expect(switchAndRetry.mock.calls[0][1]).toEqual(B);
    });

    it('dedupes the current model against an alias/canonical fallback via resolveModelId', async () => {
      const canonical: FallbackModelEntry = { provider: 'anthropic', model: 'claude-sonnet-4-5' };
      const other: FallbackModelEntry = { provider: 'glm', model: 'glm-4.6' };
      const { deps, switchAndRetry } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [canonical, other],
      });
      deps.resolveModelId = async (_p, m) =>
        m === 'sonnet' || m === 'claude-sonnet-4-5' ? 'claude-sonnet-4-5' : m;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      expect(switchAndRetry.mock.calls[0][1]).toEqual(other);
    });

    it('advances to the next entry when a switch fails, without bumping retryCount', async () => {
      const calls = 0;
      const { deps, switchAndRetry } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A, B],
        switchSucceeds: (e) => e !== A,
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      expect(switchAndRetry).toHaveBeenCalledTimes(2);
      expect(switchAndRetry.mock.calls[0][1]).toEqual(A);
      expect(switchAndRetry.mock.calls[1][1]).toEqual(B);
      expect(watchdog.getState().retryCount).toBe(0);
      expect(stateManager.setRateLimitCooldown).not.toHaveBeenCalled();
    });

    it('falls through to a cooldown when every switch fails and the chain is exhausted', async () => {
      const { deps } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
        switchSucceeds: () => false,
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      expect(stateManager.setRateLimitCooldown).toHaveBeenCalledTimes(1);
      watchdog.cancel();
    });

    it('aborts the fallback switch if the episode is superseded during resolution', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-a' };
      let resolveChain!: () => void;
      const { deps, switchAndRetry } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
      });
      deps.resolveChain = () =>
        new Promise<FallbackModelEntry[]>((r) => {
          resolveChain = () => r([A]);
        });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const pending = watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      watchdog.cancel();
      resolveChain();
      const result = await pending;
      await flush();
      expect(result).toBe(true);
      expect(switchAndRetry).not.toHaveBeenCalled();
      expect(stateManager.setRateLimitCooldown).not.toHaveBeenCalled();
      expect(watchdog.isPending()).toBe(false);
    });

    it('aborts the fallback switch if the query generation moved during resolution (B5e)', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-a' };
      let resolveChain!: () => void;
      const { deps, switchAndRetry } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
      });
      let queryGeneration = 3;
      deps.getQueryGeneration = () => queryGeneration;
      deps.resolveChain = () =>
        new Promise<FallbackModelEntry[]>((r) => {
          resolveChain = () => r([A]);
        });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const pending = watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' }, undefined, 3);
      await flush();
      queryGeneration = 9;
      resolveChain();
      const result = await pending;
      await flush();
      expect(result).toBe(true);
      expect(switchAndRetry).not.toHaveBeenCalled();
      expect(stateManager.setRateLimitCooldown).not.toHaveBeenCalled();
      expect(watchdog.isPending()).toBe(false);
    });
  });

  describe('episode tracking across repeated 429', () => {
    const A: FallbackModelEntry = { provider: 'glm', model: 'glm-a' };
    const B: FallbackModelEntry = { provider: 'minimax', model: 'mm-b' };

    it('walks A → B → cooldown as successive models 429', async () => {
      const { deps, switchAndRetry, setModel } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A, B],
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      expect(switchAndRetry.mock.calls[0][1]).toEqual(A);
      setModel(A.provider, A.model);

      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      expect(switchAndRetry.mock.calls[1][1]).toEqual(B);
      setModel(B.provider, B.model);

      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(stateManager.setRateLimitCooldown).toHaveBeenCalledTimes(1);
      expect(watchdog.getState().retryCount).toBe(1);
      watchdog.cancel();
    });

    it('maxAutoRetries counts only cooldowns, not fallback switches', async () => {
      const { deps, switchAndRetry, setModel } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A, B],
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 2 });
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      setModel(A.provider, A.model);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      setModel(B.provider, B.model);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(watchdog.getState().retryCount).toBe(1);
      watchdog.clearPendingCooldown();
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(watchdog.getState().retryCount).toBe(2);
      watchdog.clearPendingCooldown();
      const result = await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(result).toBe(false);
      expect(switchAndRetry).toHaveBeenCalledTimes(2);
    });

    it('a new user turn (different UUID) starts a fresh episode with a full budget', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 1 });
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'x' });
      expect(watchdog.getState().retryCount).toBe(1);
      const result = await watchdog.scheduleRetry('429', { uuid: 'm2', content: 'y' });
      expect(result).toBe(true);
      expect(watchdog.getState().retryCount).toBe(1);
      watchdog.clearPendingCooldown();
    });

    it('a new user turn re-arms the fallback chain (tried entries cleared)', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-a' };
      const { deps, switchAndRetry, setModel } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
        switchSucceeds: false,
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      await flush();
      expect(switchAndRetry).toHaveBeenCalledTimes(1);
      expect(switchAndRetry.mock.calls[0][1]).toEqual(A);

      setModel('anthropic', 'sonnet');
      await watchdog.scheduleRetry('429', { uuid: 'm2', content: 'hey' });
      await flush();
      expect(switchAndRetry).toHaveBeenCalledTimes(2);
      expect(switchAndRetry.mock.calls[1][1]).toEqual(A);
      watchdog.cancel();
    });
  });

  describe('consecutive-exhaustion circuit breaker (repeated 429 cycles)', () => {
    const nearResetMessage = (): string =>
      `429 rate limit; retry at ${new Date(Date.now() + 30 * 1000).toISOString()}`;

    const lastPause = (notifyPause: ReturnType<typeof mock>) => {
      const calls = notifyPause.mock.calls;
      return calls[calls.length - 1][0] as { kind: string; reason: string; resetAt?: number };
    };

    const lastCooldownArgs = (stateManager: ProcessingStateManager) => {
      const calls = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls;
      return calls[calls.length - 1][0] as {
        retryCount: number;
        maxRetries: number;
        retryAt: number;
      };
    };

    it('parks instead of re-entering short reset windows once cycles keep exhausting', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 5 });
      for (let i = 0; i < 3; i++) {
        await watchdog.scheduleRetry(nearResetMessage(), { uuid: 'm1', content: 'hi' });
        expect(lastPause(notifyPause).reason).toBe('parsed-reset');
        expect(watchdog.retryNow()).toBe(true);
        await flush();
      }
      const parkArmedAt = Date.now();
      await watchdog.scheduleRetry(nearResetMessage(), { uuid: 'm1', content: 'hi' });
      const pause = lastPause(notifyPause);
      expect(pause.reason).toBe('escalated-park');
      expect(pause.kind).toBe('usage_limit');
      expect(pause.resetAt).toBeGreaterThan(parkArmedAt + 5 * 60 * 1000);
      const cooldownArgs = lastCooldownArgs(stateManager);
      expect(cooldownArgs.retryAt).toBeGreaterThanOrEqual(
        parkArmedAt + BACKOFF_LADDER_MS[0] * (1 - BACKOFF_JITTER)
      );
      expect(cooldownArgs.retryCount).toBe(0);
      expect(watchdog.getState().retryCount).toBe(0);
      watchdog.cancel();
    });

    it.each(['m1', 'm2'])(
      'restores exhausted cycles after restart for message %s',
      async (messageId) => {
        const { deps, notifyPause } = createMockDeps({ chain: [] });
        const original = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 5 });
        for (let index = 0; index < 3; index++) {
          await original.scheduleRetry(nearResetMessage(), { uuid: 'm1', content: 'hi' });
          original.retryNow();
          await flush();
        }
        await original.scheduleRetry(nearResetMessage(), { uuid: 'm1', content: 'hi' });
        const stored = lastCooldownArgs(stateManager) as ReturnType<typeof lastCooldownArgs> & {
          exhaustedCycles?: number;
          messageId?: string;
        };
        expect(stored.exhaustedCycles).toBe(3);
        original.cancel();
        const restored = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 5 });
        try {
          restored.armPersistedCooldown(
            Date.now() + 10,
            stored.messageId,
            undefined,
            stored.exhaustedCycles
          );
          await new Promise((resolve) => setTimeout(resolve, 30));
          const armedAt = Date.now();
          await restored.scheduleRetry(nearResetMessage(), { uuid: messageId, content: 'hi' });
          expect(lastPause(notifyPause).reason).toBe(
            messageId === 'm1' ? 'escalated-park' : 'parsed-reset'
          );
          if (messageId === 'm1') {
            expect(lastCooldownArgs(stateManager).retryAt).toBeGreaterThanOrEqual(
              armedAt + BACKOFF_LADDER_MS[1] * (1 - BACKOFF_JITTER)
            );
          }
        } finally {
          restored.cancel();
        }
      }
    );

    it.each(['m1', 'm2'])(
      'manual retry preserves restored escalation for %s',
      async (messageId) => {
        const { deps, notifyPause } = createMockDeps({ chain: [] });
        const restored = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 5 });
        restored.armPersistedCooldown(Date.now() + 60_000, 'm1', undefined, 3);
        try {
          const raw = {} as Database;
          bindGateway(raw, {
            run: async (op, input) => {
              expect(op.name).toBe('jobs.releaseRateLimitDeliveries');
              expect(input).toEqual({ sessionId: 's' });
              return true;
            },
          } as unknown as DbGateway);
          const session = {
            rateLimitWatchdog: restored,
            networkPause: { resumeNow: async () => false },
            session: { id: 's' },
            stateManager,
            db: {
              getSession: () => ({ processingState: null }),
              getDatabase: () => raw,
            },
          } as unknown as AgentSession;
          expect(await AgentSession.prototype.retryNowAfterRateLimit.call(session)).toBe(true);
          expect(restored.isPersistedCooldownArmed()).toBe(false);
          await restored.scheduleRetry(nearResetMessage(), { uuid: messageId, content: 'hi' });
          expect(lastPause(notifyPause).reason).toBe(
            messageId === 'm1' ? 'escalated-park' : 'parsed-reset'
          );
          expect(lastCooldownArgs(stateManager)).toMatchObject({
            exhaustedCycles: messageId === 'm1' ? 4 : 0,
          });
        } finally {
          restored.cancel();
        }
      }
    );

    it('re-exhaustions that never fired a retry do not consume the escalation budget', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 5 });
      for (let i = 0; i < 4; i++) {
        await watchdog.scheduleRetry(nearResetMessage(), { uuid: 'm1', content: 'hi' });
      }
      expect(lastPause(notifyPause).reason).toBe('parsed-reset');
      watchdog.cancel();
    });

    it('a new user message resets the escalation', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 5 });
      for (let i = 0; i < 3; i++) {
        await watchdog.scheduleRetry(nearResetMessage(), { uuid: 'm1', content: 'hi' });
        expect(watchdog.retryNow()).toBe(true);
        await flush();
      }
      await watchdog.scheduleRetry(nearResetMessage(), { uuid: 'm2', content: 'hey' });
      const pause = lastPause(notifyPause);
      expect(pause.reason).toBe('parsed-reset');
      expect(pause.resetAt ?? 0).toBeLessThan(Date.now() + 5 * 60 * 1000);
      watchdog.cancel();
    });

    it('counts one cycle per error event even when fallback re-entries reschedule', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-a' };
      const { deps, notifyPause, setModel } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
        switchSucceeds: false,
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 5 });
      for (let i = 0; i < 3; i++) {
        await watchdog.scheduleRetry(nearResetMessage(), { uuid: 'm1', content: 'hi' });
        await flush();
        await flush();
        expect(lastPause(notifyPause).reason).toBe('parsed-reset');
        expect(watchdog.retryNow()).toBe(true);
        await flush();
        setModel('anthropic', 'sonnet');
      }
      await watchdog.scheduleRetry(nearResetMessage(), { uuid: 'm1', content: 'hi' });
      await flush();
      expect(lastPause(notifyPause).reason).toBe('escalated-park');
      watchdog.cancel();
    });

    it('parks keep escalating with each further exhausted cycle', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 5 });
      for (let i = 0; i < 4; i++) {
        await watchdog.scheduleRetry(nearResetMessage(), { uuid: 'm1', content: 'hi' });
        expect(watchdog.retryNow()).toBe(true);
        await flush();
      }
      const parkArmedAt = Date.now();
      await watchdog.scheduleRetry(nearResetMessage(), { uuid: 'm1', content: 'hi' });
      const pause = lastPause(notifyPause);
      expect(pause.reason).toBe('escalated-park');
      expect(pause.resetAt ?? 0).toBeGreaterThanOrEqual(
        parkArmedAt + BACKOFF_LADDER_MS[1] * (1 - BACKOFF_JITTER)
      );
      watchdog.cancel();
    });

    it('an escalated park over an unparseable limit still triggers LLM refinement', async () => {
      const resetAt = Date.now() + 2 * 60 * 60 * 1000;
      const classify = mock(async () => ({
        resetAtMs: resetAt,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 5 });
      for (let i = 0; i < 3; i++) {
        await watchdog.scheduleRetry(nearResetMessage(), { uuid: 'm1', content: 'x' });
        expect(watchdog.retryNow()).toBe(true);
        await flush();
      }
      await watchdog.scheduleRetry('firewall throttled, no timestamps in body', {
        uuid: 'm1',
        content: 'x',
      });
      expect(lastPause(notifyPause).reason).toBe('escalated-park');
      await flush();
      await flush();

      expect(classify).toHaveBeenCalledTimes(1);
      const calls = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls;
      expect(calls[calls.length - 1][0].retryAt).toBe(resetAt + RESET_BUFFER_MS);
      expect(lastPause(notifyPause)).toMatchObject({
        kind: 'usage_limit',
        resetAt: resetAt + RESET_BUFFER_MS,
      });
      watchdog.cancel();
    });

    it('refinement cannot shorten an escalated park below its floor', async () => {
      const nearResetAt = Date.now() + 30 * 1000;
      const classify = mock(async () => ({
        resetAtMs: nearResetAt,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 5 });
      for (let i = 0; i < 3; i++) {
        await watchdog.scheduleRetry(nearResetMessage(), { uuid: 'm1', content: 'x' });
        expect(watchdog.retryNow()).toBe(true);
        await flush();
      }
      const parkArmedAt = Date.now();
      await watchdog.scheduleRetry('firewall throttled, no timestamps in body', {
        uuid: 'm1',
        content: 'x',
      });
      expect(lastPause(notifyPause).reason).toBe('escalated-park');
      await flush();
      await flush();

      expect(classify).toHaveBeenCalledTimes(1);
      const calls = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls;
      expect(calls[calls.length - 1][0].retryAt).toBeGreaterThanOrEqual(
        parkArmedAt + BACKOFF_LADDER_MS[0] * (1 - BACKOFF_JITTER)
      );
      expect(lastPause(notifyPause).resetAt ?? 0).toBeGreaterThan(nearResetAt + RESET_BUFFER_MS);
      watchdog.cancel();
    });
  });

  describe('hold reason and since', () => {
    type HoldPayload = { reason?: string; since?: number; retryAt: number };
    const writesOf = (set: unknown) =>
      (set as ReturnType<typeof mock>).mock.calls.map((call) => call[0] as HoldPayload);

    it('writes reason limit and the hold start for a usage limit', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const before = Date.now();
      await watchdog.scheduleRetry(
        '429',
        { uuid: 'm1', content: 'x' },
        { resetAtMs: Date.now() + 60 * 60 * 1000, kind: 'usage_limit' }
      );
      const [held] = writesOf(stateManager.setRateLimitCooldown);
      expect(held.reason).toBe('limit');
      expect(held.since).toBeGreaterThanOrEqual(before);
      expect(held.since).toBeLessThanOrEqual(Date.now());
      watchdog.cancel();
    });

    it('keeps the hold start across later cooldowns of the same hold', async () => {
      const now = spyOn(Date, 'now');
      try {
        const start = 1_800_000_000_000;
        now.mockReturnValue(start);
        const { deps } = createMockDeps({ chain: [] });
        const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
        await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'x' });
        watchdog.clearPendingCooldown();
        now.mockReturnValue(start + 10 * 60 * 1000);
        await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'x' });
        const writes = writesOf(stateManager.setRateLimitCooldown);
        expect(writes).toHaveLength(2);
        expect(writes.map((w) => w.since)).toEqual([start, start]);
        expect(writes.map((w) => w.reason)).toEqual(['limit', 'limit']);
        watchdog.cancel();
      } finally {
        now.mockRestore();
      }
    });

    it('gives a new hold after recovery a new start', async () => {
      const now = spyOn(Date, 'now');
      try {
        const start = 1_800_000_000_000;
        now.mockReturnValue(start);
        const { deps } = createMockDeps({ chain: [] });
        const watchdog = new RateLimitWatchdog('s', stateManager, deps);
        await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'x' });
        watchdog.reset();
        now.mockReturnValue(start + 60 * 60 * 1000);
        await watchdog.scheduleRetry('429', { uuid: 'm2', content: 'y' });
        const writes = writesOf(stateManager.setRateLimitCooldown);
        expect(writes.map((w) => w.since)).toEqual([start, start + 60 * 60 * 1000]);
        watchdog.cancel();
      } finally {
        now.mockRestore();
      }
    });

    it('gives a new message a new start after the hold was cancelled', async () => {
      const now = spyOn(Date, 'now');
      try {
        const start = 1_800_000_000_000;
        now.mockReturnValue(start);
        const { deps } = createMockDeps({ chain: [] });
        const watchdog = new RateLimitWatchdog('s', stateManager, deps);
        await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'x' });
        watchdog.cancel();
        now.mockReturnValue(start + 30 * 60 * 1000);
        await watchdog.scheduleRetry('429', { uuid: 'm2', content: 'y' });
        const writes = writesOf(stateManager.setRateLimitCooldown);
        expect(writes.map((w) => w.since)).toEqual([start, start + 30 * 60 * 1000]);
        watchdog.cancel();
      } finally {
        now.mockRestore();
      }
    });

    it.each(['limit', 'overloaded', 'server_error'] as const)(
      'keeps a restored %s hold reason and start on its next cooldown',
      async (reason) => {
        const since = Date.now() - 20 * 60 * 1000;
        const { deps } = createMockDeps({ chain: [] });
        const watchdog = new RateLimitWatchdog('s', stateManager, deps);
        watchdog.armPersistedCooldown(Date.now() + 10, 'm1', undefined, 0, { reason, since });
        await new Promise((resolve) => setTimeout(resolve, 30));
        await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'x' });
        const [next] = writesOf(stateManager.setRateLimitCooldown);
        expect(next.reason).toBe(reason);
        expect(next.since).toBe(since);
        watchdog.cancel();
      }
    );

    it('keeps reason and start when a failed refinement re-arms the cooldown', async () => {
      const { deps } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = mock(async () => ({
        resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const originalSet = stateManager.setRateLimitCooldown as ReturnType<typeof mock>;
      let stateWrites = 0;
      (stateManager as unknown as { setRateLimitCooldown: unknown }).setRateLimitCooldown = mock(
        async (payload: unknown) => {
          stateWrites += 1;
          if (stateWrites === 2) throw new Error('publish rejected after persist');
          return originalSet(payload);
        }
      );
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      await flush();
      await flush();
      const writes = writesOf(originalSet);
      expect(writes.length).toBeGreaterThanOrEqual(2);
      const rearm = writes[writes.length - 1];
      expect(rearm.reason).toBe('limit');
      expect(rearm.since).toBe(writes[0].since);
      watchdog.cancel();
    });

    it('keeps reason and start when a stale write restores the newer cooldown', async () => {
      const { deps } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = mock(async () => ({
        resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const originalSet = stateManager.setRateLimitCooldown as ReturnType<typeof mock>;
      let releaseStateWrite: () => void = () => {};
      const writeGate = new Promise<void>((resolve) => {
        releaseStateWrite = resolve;
      });
      let stateWrites = 0;
      (stateManager as unknown as { setRateLimitCooldown: unknown }).setRateLimitCooldown = mock(
        async (payload: unknown) => {
          stateWrites += 1;
          if (stateWrites === 2) await writeGate;
          return originalSet(payload);
        }
      );
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      await flush();
      await watchdog.scheduleRetry('throttled by proxy again', { uuid: 'm1', content: 'x' });
      await flush();
      releaseStateWrite();
      await flush();
      await flush();
      const writes = writesOf(originalSet);
      const restored = writes[writes.length - 1];
      expect(restored.retryAt).not.toBe(writes[0].retryAt);
      expect(restored.reason).toBe('limit');
      expect(restored.since).toBe(writes[0].since);
      watchdog.cancel();
    });
  });

  describe('overloaded hold', () => {
    it('holds an overloaded turn even when a fallback model is available', async () => {
      const fallback: FallbackModelEntry = { provider: 'glm', model: 'glm-4.6' };
      const { deps, switchAndRetry } = createMockDeps({ chain: [fallback] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const heldAt = Date.now();
      expect(
        await watchdog.scheduleRetry(
          '529 overloaded',
          { uuid: 'm1', content: 'hi' },
          { hold: 'overloaded' }
        )
      ).toBe(true);
      await flush();
      expect(switchAndRetry).not.toHaveBeenCalled();
      const held = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls[0][0];
      expect(held.reason).toBe('overloaded');
      expect(held.retryAt - heldAt).toBeGreaterThanOrEqual(5 * 60 * 1000);
      expect(watchdog.getState().status).toBe('cooldown');
      watchdog.cancel();
    });

    it('reports an overloaded hold as a rate limit, never a usage limit', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry(
        '529 overloaded',
        { uuid: 'm1', content: 'hi' },
        { hold: 'overloaded' }
      );
      await flush();
      expect(notifyPause.mock.calls[0][0]).toMatchObject({ kind: 'rate_limit' });
      watchdog.cancel();
    });

    it('holds the turn as overloaded for five minutes, then resumes it', async () => {
      jest.useFakeTimers();
      try {
        const { deps, notifyResume } = createMockDeps({ chain: [] });
        const retryCallback = mock(async (_message: Parameters<RateLimitRetryCallback>[0]) => true);
        const watchdog = new RateLimitWatchdog('s', stateManager, deps);
        watchdog.setRetryCallback(retryCallback);
        const heldAt = Date.now();
        await watchdog.scheduleRetry(
          '529 overloaded',
          { uuid: 'm1', content: 'hi' },
          { hold: 'overloaded' }
        );
        const held = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock
          .calls[0][0];
        expect(held.reason).toBe('overloaded');
        expect(held.messageId).toBe('m1');
        expect(held.retryAt - heldAt).toBeGreaterThanOrEqual(5 * 60 * 1000);
        expect(held.retryAt - heldAt).toBeLessThan(5 * 60 * 1000 + 1000);
        jest.advanceTimersByTime(5 * 60 * 1000 - 1000);
        expect(retryCallback).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1000);
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(retryCallback).toHaveBeenCalledTimes(1);
        expect(retryCallback.mock.calls[0][0]).toEqual({ uuid: 'm1', content: 'hi' });
        expect(notifyResume).toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('cancel / retryNow / reset / destroy', () => {
    it('cancel clears a pending cooldown', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(watchdog.isPending()).toBe(true);
      watchdog.cancel();
      expect(watchdog.isPending()).toBe(false);
    });

    it('isRateLimitBannerCancelled is a banner-only signal (not the raw pause flag)', async () => {
      const { deps, notifyResume } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      expect(watchdog.isRateLimitBannerCancelled()).toBe(false);

      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(watchdog.isRateLimitBannerCancelled()).toBe(false);

      watchdog.cancel(false);
      expect(notifyResume).not.toHaveBeenCalled();
      expect(watchdog.retryNow()).toBe(false);
      expect(watchdog.isRateLimitBannerCancelled()).toBe(true);

      watchdog.cancel(true);
      expect(notifyResume).toHaveBeenCalled();
      expect(watchdog.isRateLimitBannerCancelled()).toBe(false);
    });

    it('isRateLimitBannerCancelled is cleared by a new episode / fresh pause', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      watchdog.cancel(false);
      expect(watchdog.isRateLimitBannerCancelled()).toBe(true);

      await watchdog.scheduleRetry('429', { uuid: 'm2', content: 'hey' });
      expect(watchdog.isRateLimitBannerCancelled()).toBe(false);
      watchdog.cancel();
    });

    it('retryNow fires the callback and notifies resume once the query starts', async () => {
      const { deps, notifyResume } = createMockDeps({ chain: [] });
      const retryCallback = mock(async () => true);
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      watchdog.setRetryCallback(retryCallback);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      const result = watchdog.retryNow();
      expect(result).toBe(true);
      await flush();
      expect(retryCallback).toHaveBeenCalledTimes(1);
      expect(retryCallback.mock.calls[0][0]).toEqual({ uuid: 'm1', content: 'hi' });
      expect(retryCallback.mock.calls[0][1]).toBeUndefined();
      expect(notifyResume).toHaveBeenCalled();
    });

    it('retryNow does NOT notify resume and reschedules when the query fails to start', async () => {
      const { deps, notifyResume } = createMockDeps({ chain: [] });
      const retryCallback = mock(async () => false);
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      watchdog.setRetryCallback(retryCallback);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(stateManager.setRateLimitCooldown).toHaveBeenCalledTimes(1);
      const result = watchdog.retryNow();
      expect(result).toBe(true);
      await flush();
      expect(retryCallback).toHaveBeenCalledTimes(1);
      expect(notifyResume).not.toHaveBeenCalled();
      expect(watchdog.isPending()).toBe(true);
      expect(watchdog.getState().status).toBe('cooldown');
      watchdog.cancel();
    });

    it('retryNow reports not-fired and retires the pause when the cooldown-owning query was superseded (B5e)', async () => {
      const { deps, notifyPause, notifyResume } = createMockDeps({ chain: [] });
      let queryGeneration = 3;
      deps.getQueryGeneration = () => queryGeneration;
      const retryCallback = mock(async () => true);
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      watchdog.setRetryCallback(retryCallback);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' }, undefined, 3);
      expect(watchdog.isPending()).toBe(true);
      expect(notifyPause).toHaveBeenCalledTimes(1);

      queryGeneration = 9;
      expect(watchdog.retryNow()).toBe(false);
      await flush();

      expect(retryCallback).not.toHaveBeenCalled();
      expect(notifyResume).toHaveBeenCalledTimes(1);
      expect(watchdog.isPending()).toBe(false);
    });

    it('keeps the task paused (no resume) when startup retries are exhausted', async () => {
      const { deps, notifyResume } = createMockDeps({ chain: [] });
      const retryCallback = mock(async () => false);
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      watchdog.setRetryCallback(retryCallback);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(stateManager.setRateLimitCooldown).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 4; i++) {
        expect(watchdog.retryNow()).toBe(true);
        await flush();
      }

      expect(retryCallback).toHaveBeenCalledTimes(4);
      expect(notifyResume).not.toHaveBeenCalled();
      expect(stateManager.setRateLimitCooldown).toHaveBeenCalledTimes(5);
      const cooldownCalls = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock
        .calls;
      expect(cooldownCalls.at(-1)?.[0]).toMatchObject({
        manualRetry: true,
      });
      expect(watchdog.isPending()).toBe(false);
      expect(watchdog.getState().status).toBe('idle');
    });

    it('admits a manual Retry Now after startup retries are exhausted', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const retryCallback = mock(async () => false);
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      watchdog.setRetryCallback(retryCallback);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      for (let i = 0; i < 4; i++) {
        watchdog.retryNow();
        await flush();
      }
      expect(watchdog.isPending()).toBe(false);
      expect(watchdog.retryNow()).toBe(true);
      await flush();
      expect(retryCallback).toHaveBeenCalledTimes(5);
    });

    it('resets the startup-retry budget for a new user-message episode', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const retryCallback = mock(async () => false);
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      watchdog.setRetryCallback(retryCallback);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      for (let i = 0; i < 3; i++) {
        watchdog.retryNow();
        await flush();
      }
      await watchdog.scheduleRetry('429', { uuid: 'm2', content: 'hey' });
      watchdog.retryNow();
      await flush();
      expect(watchdog.isPending()).toBe(true);
      watchdog.cancel();
    });

    it('aborts a cooldown retry superseded mid-callback (no re-arm)', async () => {
      const { deps } = createMockDeps({ chain: [] });
      let resolveCb!: (ok: boolean) => void;
      const retryCallback = mock(
        () =>
          new Promise<boolean>((r) => {
            resolveCb = r;
          })
      );
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      watchdog.setRetryCallback(retryCallback);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(watchdog.retryNow()).toBe(true);
      watchdog.cancel();
      resolveCb(false);
      await flush();
      expect(watchdog.isPending()).toBe(false);
    });

    it('cancel(false) clears the cooldown without notifying resume', async () => {
      const { deps, notifyResume } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(watchdog.isPending()).toBe(true);
      watchdog.cancel(false);
      expect(watchdog.isPending()).toBe(false);
      expect(notifyResume).not.toHaveBeenCalled();
    });

    it('schedules a deferrive cooldown when a fallback re-entry exhausts the budget', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-a' };
      const { deps } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
        switchSucceeds: false,
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 0 });
      const result = await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(result).toBe(true);
      for (let i = 0; i < 6; i++) await flush();
      expect(watchdog.isPending()).toBe(true);
      expect(stateManager.setRateLimitCooldown).toHaveBeenCalled();
      watchdog.cancel();
    });

    it('does not publish pause or arm a timer if superseded during the cooldown state write', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      let resolveStateWrite!: () => void;
      Object.assign(stateManager, {
        setRateLimitCooldown: () =>
          new Promise<void>((resolve) => {
            resolveStateWrite = () => resolve();
          }),
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const pending = watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      watchdog.cancel();
      resolveStateWrite();
      await pending;
      await flush();
      expect(notifyPause).not.toHaveBeenCalled();
      expect(watchdog.isPending()).toBe(false);
    });

    it('does not publish pause or arm a timer if the query generation moved during the cooldown state write (B5e)', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      let queryGeneration = 3;
      deps.getQueryGeneration = () => queryGeneration;
      let writeCount = 0;
      let resolveStateWrite!: () => void;
      Object.assign(stateManager, {
        setRateLimitCooldown: () =>
          new Promise<void>((resolve) => {
            writeCount += 1;
            if (writeCount === 1) {
              resolveStateWrite = () => resolve();
            } else {
              resolve();
            }
          }),
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const pending = watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' }, undefined, 3);
      await flush();
      queryGeneration = 9;
      resolveStateWrite();
      await pending;
      await flush();
      expect(notifyPause).not.toHaveBeenCalled();
      expect(watchdog.isPending()).toBe(false);
      watchdog.cancel();
    });

    it('aborts the cooldown schedule if the query generation moved during resolution (B5e)', async () => {
      let resolveChain!: () => void;
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      let queryGeneration = 3;
      deps.getQueryGeneration = () => queryGeneration;
      deps.resolveChain = () =>
        new Promise<FallbackModelEntry[]>((r) => {
          resolveChain = () => r([]);
        });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const pending = watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' }, undefined, 3);
      await flush();
      queryGeneration = 9;
      resolveChain();
      const result = await pending;
      await flush();
      expect(result).toBe(true);
      expect(stateManager.setRateLimitCooldown).not.toHaveBeenCalled();
      expect(notifyPause).not.toHaveBeenCalled();
      expect(watchdog.isPending()).toBe(false);
    });

    it('aborts before writing episode state when the query moved during model resolution (B5e)', async () => {
      let resolveCanonical!: () => void;
      const { deps } = createMockDeps({ chain: [] });
      let queryGeneration = 3;
      deps.getQueryGeneration = () => queryGeneration;
      deps.resolveModelId = () =>
        new Promise<string>((r) => {
          resolveCanonical = () => r('claude-sonnet');
        });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const pending = watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' }, undefined, 3);
      await flush();
      queryGeneration = 9;
      resolveCanonical();
      const result = await pending;
      await flush();
      expect(result).toBe(true);
      expect(watchdog.getState().triedEntries).toEqual([]);
      expect(watchdog.getState().retryCount).toBe(0);
      expect(stateManager.setRateLimitCooldown).not.toHaveBeenCalled();
    });

    it('cancel() clears the stale last user message (no re-entry re-arm)', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(watchdog.getState().lastUserMessage).toEqual({ uuid: 'm1', content: 'hi' });
      watchdog.cancel();
      expect(watchdog.getState().lastUserMessage).toBeNull();
    });

    it('threads the captured episode generation into switchAndRetry', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-a' };
      let receivedGen: number | undefined;
      const { deps } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
      });
      deps.switchAndRetry = mock(async (_msg, _entry, gen: number) => {
        receivedGen = gen;
        return true;
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      expect(receivedGen).toBe(0);
    });

    it('threads the captured query generation into switchAndRetry (B5e)', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-a' };
      let receivedQueryGen: number | undefined;
      let queryGeneration = 3;
      const { deps } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
      });
      deps.getQueryGeneration = () => queryGeneration;
      deps.switchAndRetry = mock(async (_msg, _entry, _gen: number, qGen?: number) => {
        receivedQueryGen = qGen;
        return true;
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' }, undefined, 3);
      await flush();
      expect(receivedQueryGen).toBe(3);
    });

    it('skips the re-entry deferred cooldown when the query moved after a rejected switch (B5e)', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-a' };
      let switchCalls = 0;
      let queryGeneration = 3;
      const { deps, notifyPause } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
      });
      deps.getQueryGeneration = () => queryGeneration;
      deps.switchAndRetry = mock(async () => {
        switchCalls += 1;
        if (switchCalls === 1) {
          queryGeneration = 9;
          throw new Error('switch rejected');
        }
        return false;
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' }, undefined, 3);
      await flush();
      await flush();
      expect(stateManager.setRateLimitCooldown).not.toHaveBeenCalled();
      expect(notifyPause).not.toHaveBeenCalled();
      watchdog.cancel();
    });

    it('rejects an already-stale recovery at entry before touching the episode (B5e)', async () => {
      let queryGeneration = 3;
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      deps.getQueryGeneration = () => queryGeneration;
      queryGeneration = 9;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const result = await watchdog.scheduleRetry(
        '429 rate limit',
        { uuid: 'm1', content: 'hi' },
        undefined,
        3
      );
      expect(result).toBe(true);
      expect(watchdog.getState().lastUserMessage).toBeNull();
      expect(watchdog.getState().retryCount).toBe(0);
      expect(stateManager.setRateLimitCooldown).not.toHaveBeenCalled();
      expect(notifyPause).not.toHaveBeenCalled();
      expect(watchdog.isPending()).toBe(false);
    });

    it('aborts a fired cooldown retry when the query generation moved after arming (B5e)', async () => {
      let queryGeneration = 3;
      const { deps, notifyResume } = createMockDeps({ chain: [] });
      deps.getQueryGeneration = () => queryGeneration;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      const retryCallback = mock(async (): Promise<boolean> => true);
      watchdog.setRetryCallback(retryCallback);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' }, undefined, 3);
      queryGeneration = 9;

      await (
        watchdog as unknown as { fireCooldownRetry: (m: string) => Promise<void> }
      ).fireCooldownRetry('429');

      expect(retryCallback).not.toHaveBeenCalled();
      expect(notifyResume).toHaveBeenCalledTimes(1);
      watchdog.cancel();
    });

    it('threads the captured episode generation into the retry callback', async () => {
      let receivedGen: number | undefined;
      const { deps } = createMockDeps({ chain: [] });
      const retryCallback = mock(async (_msg, _switchTo, gen: number) => {
        receivedGen = gen;
        return true;
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      watchdog.setRetryCallback(retryCallback);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(watchdog.retryNow()).toBe(true);
      await flush();
      expect(receivedGen).toBe(0);
    });

    it('aborts the fallback re-entry if superseded during the canonical resolve', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-a' };
      let glmCalls = 0;
      let resolveCanon!: () => void;
      const { deps } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
        switchSucceeds: false,
      });
      deps.resolveModelId = (_p: string, model: string) => {
        if (model !== 'glm-a') return Promise.resolve(model);
        glmCalls += 1;
        if (glmCalls === 2) {
          return new Promise<string>((r) => {
            resolveCanon = () => r('glm-a');
          });
        }
        return Promise.resolve('glm-a');
      };
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      watchdog.cancel();
      resolveCanon();
      await flush();
      expect(watchdog.getState().triedEntries).not.toContain('glm/glm-a');
      expect(watchdog.isPending()).toBe(false);
    });

    it('retryNow returns false during a fallback-pending switch', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-4.6' };
      const { deps } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
      });
      deps.switchAndRetry = () => new Promise(() => {});
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(watchdog.getState().fallbackPending).toBe(true);
      expect(watchdog.retryNow()).toBe(false);
    });

    it('cancel() during an in-flight fallback aborts it (no switch, no re-enqueue)', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-4.6' };
      let resolveSwitch: (ok: boolean) => void = () => {};
      const switchAndRetry = mock(
        (_msg: Msg | null, _entry: FallbackModelEntry): Promise<boolean> =>
          new Promise<boolean>((r) => (resolveSwitch = r))
      );
      const { deps } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
      });
      deps.switchAndRetry = switchAndRetry;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      expect(watchdog.getState().fallbackPending).toBe(true);

      watchdog.cancel();
      resolveSwitch(true);
      await flush();

      expect(switchAndRetry).toHaveBeenCalledTimes(1);
      expect(watchdog.getState().triedEntries).not.toContain('glm/glm-4.6');
      expect(stateManager.setRateLimitCooldown).not.toHaveBeenCalled();
      expect(watchdog.getState().fallbackPending).toBe(false);
    });

    it('reset clears the episode (tried entries + chain + retryCount)', async () => {
      const A: FallbackModelEntry = { provider: 'glm', model: 'glm-4.6' };
      const { deps } = createMockDeps({
        current: { provider: 'anthropic', model: 'sonnet' },
        chain: [A],
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      await flush();
      watchdog.reset();
      expect(watchdog.getState().status).toBe('idle');
      expect(watchdog.getState().retryCount).toBe(0);
      expect(watchdog.getState().triedEntries).toEqual([]);
      expect(watchdog.getState().fallbackChain).toBeNull();
      expect(watchdog.getState().lastUserMessage).toBeNull();
    });

    it('destroy cancels timers and clears the callback', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const retryCallback = mock(async () => {});
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      watchdog.setRetryCallback(retryCallback);
      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      watchdog.destroy();
      expect(() => watchdog.retryNow()).not.toThrow();
    });
  });

  describe('decision table pins', () => {
    it('billing-terminal outranks a usable hinted reset: surfaces without any cooldown', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const result = await watchdog.scheduleRetry(
        "403 You've reached your usage limit for this billing cycle",
        { uuid: 'm1', content: 'x' },
        {
          billingTerminal: true,
          kind: 'usage_limit',
          resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
        }
      );
      expect(result).toBe(false);
      expect(stateManager.setRateLimitCooldown).not.toHaveBeenCalled();
      expect(notifyPause).not.toHaveBeenCalled();
      expect(watchdog.isPending()).toBe(false);
    });

    it('billing-terminal surfaces after a non-empty chain is exhausted (all entries unavailable)', async () => {
      const A: FallbackModelEntry = { provider: 'minimax', model: 'abab6.5' };
      const { deps, notifyPause, switchAndRetry } = createMockDeps({
        chain: [A],
        available: () => false,
      });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const result = await watchdog.scheduleRetry(
        '402 insufficient credits',
        { uuid: 'm1', content: 'x' },
        { billingTerminal: true, kind: 'usage_limit' }
      );
      expect(result).toBe(false);
      expect(switchAndRetry).not.toHaveBeenCalled();
      expect(stateManager.setRateLimitCooldown).not.toHaveBeenCalled();
      expect(notifyPause).not.toHaveBeenCalled();
    });

    it('a hinted reset beyond the 7-day horizon is ignored; the ladder arms but the hinted kind labels the pause', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const before = Date.now();
      const result = await watchdog.scheduleRetry(
        '429',
        { uuid: 'm1', content: 'x' },
        { resetAtMs: Date.now() + MAX_RESET_HORIZON_MS + 60 * 1000, kind: 'usage_limit' }
      );
      expect(result).toBe(true);
      expect(watchdog.getState().retryCount).toBe(1);
      expect(notifyPause.mock.calls[0][0]).toMatchObject({
        kind: 'usage_limit',
        reason: 'backoff-ladder',
      });
      const write = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls[0][0];
      expect(write.retryAt - before).toBeGreaterThan(8 * 60 * 1000);
      expect(write.retryAt - before).toBeLessThan(12 * 60 * 1000);
      watchdog.cancel();
    });

    it('a hinted reset just inside the 7-day horizon still free-waits', async () => {
      const resetAt = Date.now() + MAX_RESET_HORIZON_MS - 60 * 1000;
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const result = await watchdog.scheduleRetry(
        '429',
        { uuid: 'm1', content: 'x' },
        { resetAtMs: resetAt, kind: 'usage_limit' }
      );
      expect(result).toBe(true);
      expect(watchdog.getState().retryCount).toBe(0);
      expect(notifyPause.mock.calls[0][0]).toMatchObject({
        kind: 'usage_limit',
        reason: 'parsed-reset',
      });
      watchdog.cancel();
    });

    it('the reset-horizon policy value itself is exactly seven days', () => {
      expect(MAX_RESET_HORIZON_MS).toBe(7 * 24 * 60 * 60 * 1000);
    });

    it('ladder pause kind falls back to message classification when the hint carries no kind', async () => {
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
      const result = await watchdog.scheduleRetry(
        'quota exceeded for today',
        { uuid: 'm1', content: 'x' },
        { resetAtMs: Date.now() - 1000 }
      );
      expect(result).toBe(true);
      expect(watchdog.getState().retryCount).toBe(1);
      expect(notifyPause.mock.calls[0][0]).toMatchObject({ kind: 'usage_limit' });
      watchdog.cancel();
    });

    it('the ladder delay steps with the episode retry count (10min step, then 30min step)', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 5 });
      const msg = { uuid: 'm1', content: 'x' };
      const beforeFirst = Date.now();
      await watchdog.scheduleRetry('429', msg);
      const beforeSecond = Date.now();
      await watchdog.scheduleRetry('429', msg);
      const writes = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls;
      expect(writes[0][0].retryAt - beforeFirst).toBeGreaterThan(8 * 60 * 1000);
      expect(writes[0][0].retryAt - beforeFirst).toBeLessThan(12 * 60 * 1000);
      expect(writes[1][0].retryAt - beforeSecond).toBeGreaterThan(24 * 60 * 1000);
      expect(writes[1][0].retryAt - beforeSecond).toBeLessThan(36 * 60 * 1000);
      watchdog.cancel();
    });

    it('the ladder policy values themselves are 10 then 30 minutes', () => {
      expect(BACKOFF_LADDER_MS.slice(0, 2)).toEqual([10 * 60 * 1000, 30 * 60 * 1000]);
    });

    it('ignores an LLM-refined reset in the past and keeps the ladder cooldown', async () => {
      const classify = mock(async () => ({
        resetAtMs: Date.now() - 60 * 1000,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      await flush();

      expect(
        (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls
      ).toHaveLength(1);
      expect(notifyPause).toHaveBeenCalledTimes(1);
      watchdog.cancel();
    });

    it('ignores an LLM-refined reset beyond the 7-day horizon and keeps the ladder cooldown', async () => {
      const classify = mock(async () => ({
        resetAtMs: Date.now() + MAX_RESET_HORIZON_MS + 60 * 1000,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      await flush();

      expect(
        (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls
      ).toHaveLength(1);
      expect(notifyPause).toHaveBeenCalledTimes(1);
      watchdog.cancel();
    });

    it('normalizes an epoch-seconds LLM reset and re-arms at reset plus buffer', async () => {
      const resetSec = Math.floor((Date.now() + 2 * 60 * 60 * 1000) / 1000);
      const classify = mock(async () => ({
        resetAtMs: resetSec,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      await flush();

      const calls = (stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock.calls;
      expect(calls[1][0].retryAt).toBe(resetSec * 1000 + RESET_BUFFER_MS);
      watchdog.cancel();
    });

    it('a kind-only LLM assessment (no reset) neither re-arms nor relabels the pause', async () => {
      const classify = mock(async () => ({
        resetAtMs: null,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry('throttled by waf', { uuid: 'm1', content: 'x' });
      await flush();
      await flush();

      expect(notifyPause).toHaveBeenCalledTimes(1);
      expect(notifyPause.mock.calls[0][0]).toMatchObject({ kind: 'rate_limit' });
      expect(watchdog.getState().limitKind).toBe('rate_limit');
      watchdog.cancel();
    });

    it('skips LLM refinement when a usable hinted reset scheduled the cooldown', async () => {
      const classify = mock(async () => ({
        resetAtMs: Date.now() + 3 * 60 * 60 * 1000,
        kind: 'usage_limit' as const,
        notALimit: false,
      }));
      const { deps, notifyPause } = createMockDeps({ chain: [] });
      deps.classifyUnknownLimit = classify;
      const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });

      await watchdog.scheduleRetry(
        'throttled by waf',
        { uuid: 'm1', content: 'x' },
        { resetAtMs: Date.now() + 2 * 60 * 60 * 1000, kind: 'usage_limit' }
      );
      await flush();
      await flush();

      expect(classify).not.toHaveBeenCalled();
      expect(notifyPause).toHaveBeenCalledTimes(1);
      watchdog.cancel();
    });

    it('isManualRecoveryPause is true after startup retries are exhausted', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const retryCallback = mock(async () => false);
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      watchdog.setRetryCallback(retryCallback);
      expect(watchdog.isManualRecoveryPause()).toBe(false);

      await watchdog.scheduleRetry('429', { uuid: 'm1', content: 'hi' });
      for (let i = 0; i < 4; i++) {
        watchdog.retryNow();
        await flush();
      }

      expect(watchdog.isManualRecoveryPause()).toBe(true);
      expect(watchdog.isRecoveryPending()).toBe(true);
    });

    it('reset clears the paused limit kind alongside the episode', async () => {
      const { deps } = createMockDeps({ chain: [] });
      const watchdog = new RateLimitWatchdog('s', stateManager, deps);
      await watchdog.scheduleRetry(
        '429',
        { uuid: 'm1', content: 'x' },
        { resetAtMs: Date.now() + 60 * 60 * 1000, kind: 'usage_limit' }
      );
      expect(watchdog.getState().limitKind).toBe('usage_limit');
      watchdog.reset();
      expect(watchdog.getState().limitKind).toBeNull();
      expect(watchdog.getState().retryCount).toBe(0);
    });
  });
});

describe('RateLimitWatchdog persisted cooldown arming', () => {
  it('reports a cooling state and retry time for an armed persisted cooldown', () => {
    const watchdog = new RateLimitWatchdog('s', createMockStateManager(), createMockDeps());
    watchdog.armPersistedCooldown(Date.now() + 60_000);
    const state = watchdog.getState();

    expect(state.retryAt).not.toBeNull();
    expect(state.persistedCooldown).toBe(true);
    watchdog.cancel();
  });

  it('clears the persisted arm when the timer fires', async () => {
    const expiry = mock(() => {});
    const watchdog = new RateLimitWatchdog('s', createMockStateManager(), createMockDeps());
    watchdog.armPersistedCooldown(Date.now() + 20, 'msg-x', expiry);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(watchdog.getState().retryAt).toBeNull();
    expect(watchdog.getState().persistedCooldown).toBe(false);
    expect(expiry).toHaveBeenCalledTimes(1);
  });

  it('allows an immediate retry while only the persisted arm is active', () => {
    const watchdog = new RateLimitWatchdog('s', createMockStateManager(), createMockDeps());
    watchdog.armPersistedCooldown(Date.now() + 60_000);

    expect(watchdog.retryNow()).toBe(true);
    expect(watchdog.getState().retryAt).toBeNull();
    expect(watchdog.getState().persistedCooldown).toBe(false);
  });

  it('reports an armed persisted cooldown without an episode message', () => {
    const watchdog = new RateLimitWatchdog('s', createMockStateManager(), createMockDeps());
    watchdog.armPersistedCooldown(Date.now() + 60_000);

    expect(watchdog.isPersistedCooldownArmed()).toBe(true);
    expect(watchdog.getPersistedEpisodeMessageUuid()).toBeNull();
    watchdog.cancel();
  });

  it('exposes the persisted episode message for a manual retry', () => {
    const watchdog = new RateLimitWatchdog('s', createMockStateManager(), createMockDeps());
    watchdog.armPersistedCooldown(Date.now() + 60_000, 'msg-persisted');

    expect(watchdog.getPersistedEpisodeMessageUuid()).toBe('msg-persisted');
    watchdog.retryNow();
    expect(watchdog.getPersistedEpisodeMessageUuid()).toBeNull();
  });
});

describe('RateLimitWatchdog desktop-control model chain', () => {
  const A: FallbackModelEntry = { provider: 'custom:a', model: 'a1' };
  const B: FallbackModelEntry = { provider: 'custom:b', model: 'b1' };
  const C: FallbackModelEntry = { provider: 'custom:c', model: 'c1' };
  const G: FallbackModelEntry = { provider: 'glm', model: 'glm-4.6' };

  function desktop(opts: {
    current?: FallbackModelEntry;
    available?: Set<FallbackModelEntry>;
    switches?: (entry: FallbackModelEntry) => boolean;
  }) {
    let current = opts.current ?? A;
    const available = opts.available ?? new Set([A, B, C]);
    const switched: string[] = [];
    const saved: Record<string, ModelLimit>[] = [];
    const stateManager = createMockStateManager();
    const deps: RateLimitWatchdogDeps = {
      getCurrentModel: () => current,
      resolveChain: async () => [G],
      desktopChain: () => [A, B, C],
      isEntryAvailable: async (entry) =>
        [...available].some((e) => e.provider === entry.provider && e.model === entry.model),
      switchAndRetry: async (_message, entry) => {
        switched.push(entry.model);
        const ok = opts.switches ? opts.switches(entry) : true;
        if (ok) current = entry;
        return ok;
      },
      persistModelLimits: (limits) => {
        saved.push(limits);
      },
    };
    const watchdog = new RateLimitWatchdog('desk', stateManager, deps, { maxAutoRetries: 3 });
    return {
      watchdog,
      switched,
      saved,
      available,
      stateManager,
      setCurrent: (entry: FallbackModelEntry) => (current = entry),
    };
  }
  const message = { uuid: 'm1', content: 'click it' };

  it('moves an overloaded desktop turn to the next listed model without recording a model limit', async () => {
    const run = desktop({});
    await run.watchdog.scheduleRetry('529 overloaded', message, { hold: 'overloaded' });
    await flush();
    expect(run.switched).toEqual(['b1']);
    expect(run.saved).toEqual([]);
    run.watchdog.cancel();
  });

  it('never returns to an earlier entry after a failed switch, even when it recovers', async () => {
    const run = desktop({ available: new Set([A, C]), switches: (entry) => entry !== C });
    await run.watchdog.scheduleRetry('429', message, { kind: 'rate_limit' });
    await flush();
    run.available.add(B);
    await run.watchdog.scheduleRetry('429', message, { kind: 'rate_limit' });
    await flush();
    expect(run.switched).toEqual(['c1']);
    run.watchdog.cancel();
  });

  it('takes only entries after the model now running on every failure', async () => {
    const run = desktop({ available: new Set([A, C]) });
    await run.watchdog.scheduleRetry('429', message, { kind: 'rate_limit' });
    await flush();
    run.available.add(B);
    await run.watchdog.scheduleRetry('429 again', message, { kind: 'rate_limit' });
    await flush();
    expect(run.switched).toEqual(['c1']);
    run.watchdog.cancel();
  });

  it('holds an overloaded turn without leaving the list when the model is not in it', async () => {
    const run = desktop({ current: G });
    await run.watchdog.scheduleRetry('529 overloaded', message, { hold: 'overloaded' });
    await flush();
    expect(run.switched).toEqual([]);
    expect(run.saved).toEqual([]);
    const held = (run.stateManager.setRateLimitCooldown as ReturnType<typeof mock>).mock
      .calls[0][0];
    expect(held.reason).toBe('overloaded');
    run.watchdog.cancel();
  });
});

describe('AgentSession desktop-control model list', () => {
  const chain = [
    { provider: 'custom:a', model: 'a1' },
    { provider: 'custom:b', model: 'b1' },
  ];
  const session = (metadata: Record<string, unknown>, config: Record<string, unknown>) =>
    ({
      session: { metadata, config },
      desktopControlChain: AgentSession.prototype.desktopControlChain,
    }) as unknown as AgentSession;

  it('moves overloads along the list only while the worker runs a listed model', () => {
    const moves = (metadata: Record<string, unknown>, config: Record<string, unknown>) =>
      AgentSession.prototype.movesOverloadsAlongDesktopList.call(session(metadata, config));
    expect(moves({ desktopControlChain: chain }, { provider: 'custom:b', model: 'b1' })).toBe(true);
    expect(moves({ desktopControlChain: chain }, { provider: 'glm', model: 'glm-4.6' })).toBe(
      false
    );
    expect(moves({}, { provider: 'custom:a', model: 'a1' })).toBe(false);
    expect(moves({ desktopControlChain: [] }, { provider: 'custom:a', model: 'a1' })).toBe(false);
  });
});
