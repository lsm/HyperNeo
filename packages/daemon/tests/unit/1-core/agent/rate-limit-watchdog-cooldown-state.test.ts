import { describe, expect, it, mock } from 'bun:test';
import type { ProcessingStateManager } from '../../../../src/lib/agent/processing-state-manager';
import {
  RateLimitWatchdog,
  type RateLimitWatchdogDeps,
} from '../../../../src/lib/agent/rate-limit-watchdog';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const message = { uuid: 'm1', content: 'hi' };

function setup() {
  const write = mock(async (_state: Record<string, unknown>, _queryGeneration?: number) => {});
  const notifyResume = mock(() => {});
  const deps: RateLimitWatchdogDeps = {
    getCurrentModel: () => ({ provider: 'anthropic', model: 'claude-sonnet-4-5' }),
    resolveChain: async () => [],
    isEntryAvailable: async () => true,
    switchAndRetry: async () => true,
    notifyResume,
  };
  const stateManager = {
    getState: () => ({ status: 'idle' }),
    setRateLimitCooldown: write,
  } as unknown as ProcessingStateManager;
  const watchdog = new RateLimitWatchdog('s', stateManager, deps, { maxAutoRetries: 3 });
  const timerKeepsProcessAlive = () =>
    (watchdog as unknown as { cooldownTimer: { hasRef(): boolean } }).cooldownTimer.hasRef();
  return { deps, watchdog, write, notifyResume, timerKeepsProcessAlive };
}

describe('RateLimitWatchdog cooldown state and timers', () => {
  it('writes the same cooldown fields for the hold, each startup retry and the manual pause', async () => {
    const { watchdog, write, timerKeepsProcessAlive } = setup();
    watchdog.setRetryCallback(async () => false);
    await watchdog.scheduleRetry('429', message);
    expect(timerKeepsProcessAlive()).toBe(false);
    watchdog.retryNow();
    await flush();
    expect(timerKeepsProcessAlive()).toBe(false);
    for (let i = 0; i < 3; i++) {
      watchdog.retryNow();
      await flush();
    }

    const fields = {
      retryCount: 1,
      maxRetries: 3,
      retryAt: expect.any(Number),
      messageId: 'm1',
      exhaustedCycles: 0,
      reason: 'limit',
      since: write.mock.calls[0][0].since,
    };
    expect(write.mock.calls.map((call) => call[0])).toStrictEqual([
      fields,
      fields,
      fields,
      fields,
      { ...fields, manualRetry: true },
    ]);
  });

  it('retires the pause without re-arming when a failed retry belongs to a replaced query', async () => {
    const { deps, watchdog, write, notifyResume } = setup();
    let queryGeneration = 3;
    deps.getQueryGeneration = () => queryGeneration;
    watchdog.setRetryCallback(async () => {
      queryGeneration = 9;
      return false;
    });
    await watchdog.scheduleRetry('429', message, undefined, 3);
    watchdog.retryNow();
    await flush();

    expect(notifyResume).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(watchdog.isPending()).toBe(false);
  });

  it('retries the original compact command on the next provider after a Copilot quota failure', async () => {
    const { deps, watchdog } = setup();
    const fallback = { provider: 'anthropic', model: 'sonnet' };
    const command = { uuid: 'compact', content: '/compact' };
    deps.getCurrentModel = () => ({ provider: 'anthropic-copilot', model: 'mai-code-2' });
    deps.resolveChain = async () => [
      { provider: 'anthropic-copilot', model: 'another-model' },
      fallback,
    ];
    const switchAndRetry = mock(async () => true);
    deps.switchAndRetry = switchAndRetry;
    await watchdog.scheduleRetry('Copilot quota exceeded: monthly quota exhausted', command, {
      kind: 'usage_limit',
      billingTerminal: true,
    });

    expect(switchAndRetry).toHaveBeenCalledTimes(1);
    expect(switchAndRetry).toHaveBeenCalledWith(command, fallback, expect.any(Number), undefined);
  });

  it('surfaces a Copilot quota with a reset when only Copilot fallbacks remain', async () => {
    const { deps, watchdog, write } = setup();
    deps.getCurrentModel = () => ({ provider: 'anthropic-copilot', model: 'gpt-5.4' });
    deps.resolveChain = async () => [{ provider: 'anthropic-copilot', model: 'gpt-5.5' }];
    const scheduled = await watchdog.scheduleRetry(
      'Copilot quota exceeded: monthly quota exhausted. Retry in 2 days',
      message,
      { kind: 'usage_limit', billingTerminal: false, resetAtMs: Date.now() + 172_800_000 }
    );
    expect(scheduled).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it('does not keep the process alive for a persisted cooldown', () => {
    const { watchdog, timerKeepsProcessAlive } = setup();
    watchdog.armPersistedCooldown(Date.now() + 60_000, 'm1');
    expect(timerKeepsProcessAlive()).toBe(false);
    watchdog.cancel();
  });
});
