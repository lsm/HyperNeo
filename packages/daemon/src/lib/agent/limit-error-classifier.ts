import type { ProviderHoldReason } from '@hyperneo/shared/provider/error-taxonomy';
import type { LimitErrorKind } from '@hyperneo/shared/provider/limit-error';
import { type CooldownDecision, RESET_BUFFER_MS } from './fallback-recovery.ts';

export {
  assessLimitError,
  isBillingTerminal,
  type LimitErrorAssessment,
  type LimitErrorConfidence,
  type LimitErrorKind,
  type LimitErrorSignal,
  normalizeEpochMs,
} from '@hyperneo/shared/provider/limit-error';

export interface LimitRetryHint {
  resetAtMs?: number | null;
  kind?: LimitErrorKind | null;
  billingTerminal?: boolean | null;
  hold?: ProviderHoldReason;
}

export function cooldownFromReset(resetAtMs: number, now: number = Date.now()): CooldownDecision {
  return {
    delayMs: Math.max(0, resetAtMs - now) + RESET_BUFFER_MS,
    retryAtMs: resetAtMs + RESET_BUFFER_MS,
    reason: 'parsed-reset',
    ladderIndex: -1,
    freeWait: true,
    reset: { resetAtMs, strategy: 'structured' },
  };
}
