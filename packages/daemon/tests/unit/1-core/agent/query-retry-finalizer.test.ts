import { describe, expect, test } from 'bun:test';
import {
  mapQueryRetryArm,
  type QueryRetryEnvironment,
  type QueryRetryErrorSignal,
  type QueryRetryRoute,
} from '../../../../src/lib/agent/query-retry-routing';
import { ErrorCategory } from '../../../../src/lib/error-manager';

const signal: QueryRetryErrorSignal = {
  rawText: 'unknown error',
  errorName: undefined,
  isStartupTimeout: false,
  isConversationNotFound: false,
  isMessageNotFound: false,
  isTransientConnectionError: false,
  isRetryableProviderError: false,
  isRateLimit: false,
  rateLimitHint: null,
  apiValidationText: null,
};

type Recovery = 'none' | 'scheduled' | 'pending' | 'cooldown';

function env(
  recovery: Recovery,
  overrides: Partial<QueryRetryEnvironment> = {}
): QueryRetryEnvironment {
  return {
    attempt: 0,
    maxProviderRetries: 3,
    providerFamily: 'anthropic',
    hasConsumedPrompt: false,
    hasQueuedPrompt: false,
    turnEnded: false,
    lifecycle: {
      processingStatus: recovery === 'cooldown' ? 'rate_limit_cooldown' : 'processing',
      abortSignalAborted: false,
      isLimitRecoveryPending: recovery === 'pending',
    },
    isCleaningUp: false,
    isSuperseded: false,
    hasRateLimitHandoff: false,
    recoveryState: { rateLimitCooldownScheduled: recovery === 'scheduled' },
    ...overrides,
  };
}

function flags(
  route: QueryRetryRoute,
  testEnv: QueryRetryEnvironment,
  errorSignal: QueryRetryErrorSignal = signal
): { action: string; skips: string } {
  const decision = mapQueryRetryArm({ errorSignal, env: testEnv }, route);
  const { finalizer } = decision;
  const skipped = [
    finalizer.skipQueueClear,
    finalizer.skipStop,
    finalizer.skipCatchIdle,
    finalizer.skipFinalizerIdle(testEnv),
    finalizer.skipBeginTerminalIdle,
    finalizer.skipErrorManager,
  ];
  return {
    action: decision.route.action,
    skips: skipped.map((skip, i) => (skip ? 'QSCFBE'[i] : '-')).join(''),
  };
}

const RECOVERIES: Recovery[] = ['none', 'scheduled', 'pending', 'cooldown'];
const same = (skips: string): string[] => [skips, skips, skips, skips];
const retry = same('Q-C-BE');
const hint = { kind: 'usage_limit', billingTerminal: true } as const;
const handoff: QueryRetryRoute = { action: 'rate_limit_handoff', hint };

describe('query retry finalizer flags', () => {
  test.each<[QueryRetryRoute, string[]]>([
    [{ action: 'startup_timeout_retry', redeliver: 'queue' }, retry],
    [{ action: 'message_not_found_retry' }, retry],
    [{ action: 'transient_retry' }, retry],
    [{ action: 'claude_auth_retry' }, retry],
    [{ action: 'stream_stall_retry' }, retry],
    [{ action: 'provider_backoff', nextAttempt: 1 }, retry],
    [{ action: 'turn_ended_redeliver' }, retry],
    [{ action: 'network_pause' }, same('Q-CFBE')],
    [{ action: 'cleanup_noop' }, same('Q-CFBE')],
    [{ action: 'superseded_noop' }, same('QSCFBE')],
    [{ action: 'turn_ended_noop' }, same('----BE')],
    [{ action: 'aborted_noop' }, ['--C-BE', '--CFBE', '--CFBE', '--CFBE']],
    [{ action: 'expected_recovery_noop' }, ['Q-C-BE', 'Q-CFBE', 'Q-CFBE', 'Q-CFBE']],
    [{ action: 'api_validation', text: 'bad' }, ['-----E', '--CF-E', '---F-E', '---F-E']],
    [
      { action: 'terminal', category: ErrorCategory.SYSTEM, messageHint: undefined },
      ['------', '------', '---F--', '---F--'],
    ],
    [handoff, same('--CFBE')],
  ])('%o', (route, expected) => {
    expect(RECOVERIES.map((recovery) => flags(route, env(recovery)).skips)).toEqual(expected);
  });

  test.each([
    ['accepted', ['--CFBE', '--CFBE', '--CFBE', '--CFBE']],
    ['thrown', ['--C-BE', '--CFBE', '--CFBE', '--CFBE']],
  ] as const)('a %s handoff', (rateLimitHandoffResult, expected) => {
    expect(
      RECOVERIES.map((recovery) => flags(handoff, env(recovery, { rateLimitHandoffResult })).skips)
    ).toEqual([...expected]);
  });

  test('a declined handoff after an interrupt becomes an abort', () => {
    const errorSignal = { ...signal, errorName: 'AbortError' };
    const results = RECOVERIES.map((recovery) =>
      flags(handoff, env(recovery, { rateLimitHandoffResult: 'declined' }), errorSignal)
    );
    expect(results).toEqual(
      ['--C-BE', '--CFBE', '--CFBE', '--CFBE'].map((skips) => ({ action: 'aborted_noop', skips }))
    );
  });

  test('a declined handoff takes the flags of the route chosen without it', () => {
    const testEnv = env('none', {
      hasRateLimitHandoff: true,
      rateLimitHandoffResult: 'declined',
    });
    expect(flags(handoff, testEnv, { ...signal, isRetryableProviderError: true })).toEqual({
      action: 'provider_backoff',
      skips: 'Q-C-BE',
    });
  });

  test('cleanup of a superseded query is treated as superseded', () => {
    expect(flags({ action: 'cleanup_noop' }, env('none', { isSuperseded: true }))).toEqual({
      action: 'superseded_noop',
      skips: 'QSCFBE',
    });
  });
});
