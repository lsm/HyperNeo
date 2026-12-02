import type { FallbackModelEntry, GlobalSettings } from '@hyperneo/shared';
import {
  extractResetTimestamp,
  type ParsedReset,
  USAGE_CAP_KEYWORDS,
} from '@hyperneo/shared/provider/limit-error';

export {
  extractResetTimestamp,
  isNonRetryableBillingError,
  MAX_RESET_HORIZON_MS,
  type ParsedReset,
  type ResetTimestampStrategy,
} from '@hyperneo/shared/provider/limit-error';

export type { FallbackModelEntry };

export const RESET_BUFFER_MS = 30 * 1000;

export const BACKOFF_LADDER_MS: readonly number[] = [
  10 * 60 * 1000,
  30 * 60 * 1000,
  60 * 60 * 1000,
  2 * 60 * 60 * 1000,
  4 * 60 * 60 * 1000,
];

export const BACKOFF_CAP_MS = 8 * 60 * 60 * 1000;

export const BACKOFF_JITTER = 0.15;

const BACKOFF_FLOOR_MS = 60 * 1000;

export function entryKey(entry: FallbackModelEntry): string {
  return `${entry.provider}/${entry.model}`;
}

export function resolveFallbackChain(
  provider: string,
  model: string,
  modelFallbackMap: Record<string, FallbackModelEntry[]> | undefined,
  fallbackModels: FallbackModelEntry[] | undefined,
  alias?: string
): FallbackModelEntry[] {
  const key = [model, alias]
    .filter((name): name is string => Boolean(name))
    .map((name) => entryKey({ provider, model: name }))
    .find((name) => modelFallbackMap && Object.hasOwn(modelFallbackMap, name));
  if (modelFallbackMap && key) {
    return [...(modelFallbackMap[key] ?? [])];
  }
  if (fallbackModels && fallbackModels.length > 0) {
    return [...fallbackModels];
  }
  return [];
}

export function sessionFallbackChain(
  session: { sessionId: string; frontSessionId: string | null },
  settings: Pick<GlobalSettings, 'neo' | 'modelFallbackMap' | 'fallbackModels'>,
  current: { provider: string; model: string; alias?: string }
): FallbackModelEntry[] {
  const own = session.sessionId.startsWith('neo:')
    ? settings.neo?.preferences?.fallbacks
    : session.sessionId === session.frontSessionId
      ? settings.neo?.front?.model?.fallbacks
      : undefined;
  if (own?.length)
    return own.map(({ provider, model, thinkingLevel }) => ({ provider, model, thinkingLevel }));
  return resolveFallbackChain(
    current.provider,
    current.model,
    settings.modelFallbackMap,
    settings.fallbackModels,
    current.alias
  );
}

export type FallbackSkipReason = 'none' | 'tried' | 'unavailable';

export interface FallbackSelection {
  next: FallbackModelEntry | null;
  exhausted: boolean;
  skipReason: FallbackSkipReason;
}

export function selectNextFallback(
  chain: FallbackModelEntry[],
  triedKeys: ReadonlySet<string>,
  isAvailable: (entry: FallbackModelEntry) => boolean,
  keyFn: (entry: FallbackModelEntry) => string = entryKey
): FallbackSelection {
  if (chain.length === 0) {
    return { next: null, exhausted: true, skipReason: 'none' };
  }

  let lastSkip: FallbackSkipReason = 'none';
  for (const entry of chain) {
    if (triedKeys.has(keyFn(entry))) {
      lastSkip = 'tried';
      continue;
    }
    if (!isAvailable(entry)) {
      lastSkip = 'unavailable';
      continue;
    }
    return { next: entry, exhausted: false, skipReason: 'none' };
  }
  return { next: null, exhausted: true, skipReason: lastSkip };
}

export type CooldownReason = 'parsed-reset' | 'backoff-ladder' | 'escalated-park';

export interface CooldownDecision {
  delayMs: number;
  retryAtMs: number;
  reason: CooldownReason;
  ladderIndex: number;
  freeWait: boolean;
  reset: ParsedReset | null;
}

export function computeCooldown(
  errorMessage: string,
  cooldownRetryCount: number,
  now: number = Date.now(),
  jitterFn: () => number = () => Math.random() * 2 - 1
): CooldownDecision {
  const parsed = extractResetTimestamp(errorMessage, now);
  if (parsed) {
    const retryAtMs = parsed.resetAtMs + RESET_BUFFER_MS;
    const delayMs = Math.max(0, parsed.resetAtMs - now) + RESET_BUFFER_MS;
    return {
      delayMs,
      retryAtMs,
      reason: 'parsed-reset',
      ladderIndex: -1,
      freeWait: true,
      reset: parsed,
    };
  }

  const lastIndex = BACKOFF_LADDER_MS.length - 1;
  const ladderIndex = Math.min(cooldownRetryCount, lastIndex);
  const base = Math.min(BACKOFF_LADDER_MS[ladderIndex], BACKOFF_CAP_MS);
  const jitter = base * BACKOFF_JITTER * jitterFn();
  const delayMs = Math.max(BACKOFF_FLOOR_MS, Math.round(base + jitter));
  return {
    delayMs,
    retryAtMs: now + delayMs,
    reason: 'backoff-ladder',
    ladderIndex,
    freeWait: false,
    reset: null,
  };
}

export function escalateCooldownDecision(
  base: CooldownDecision,
  parkLadderIndex: number,
  now: number,
  jitterFn: () => number = () => Math.random() * 2 - 1
): CooldownDecision {
  const lastIndex = BACKOFF_LADDER_MS.length - 1;
  const index = Math.min(Math.max(parkLadderIndex, 0), lastIndex);
  const parkBase = Math.min(BACKOFF_LADDER_MS[index], BACKOFF_CAP_MS);
  const jitter = parkBase * BACKOFF_JITTER * jitterFn();
  const parkDelayMs = Math.max(BACKOFF_FLOOR_MS, Math.round(parkBase + jitter));
  if (base.delayMs >= parkDelayMs) {
    return { ...base, reason: 'escalated-park', ladderIndex: index };
  }
  return {
    delayMs: parkDelayMs,
    retryAtMs: now + parkDelayMs,
    reason: 'escalated-park',
    ladderIndex: index,
    freeWait: base.freeWait,
    reset: base.reset,
  };
}

export function floorCooldownDecision(
  decision: CooldownDecision,
  floorMs: number,
  now: number
): CooldownDecision {
  if (decision.delayMs >= floorMs) return decision;
  return { ...decision, delayMs: floorMs, retryAtMs: now + floorMs };
}

export function classifyLimitKind(
  errorMessage: string,
  decision: CooldownDecision
): 'rate_limit' | 'usage_limit' {
  if (decision.reason === 'parsed-reset') {
    return 'usage_limit';
  }
  if (decision.reason === 'escalated-park' && decision.reset !== null) {
    return 'usage_limit';
  }
  const lower = errorMessage.toLowerCase();
  if (USAGE_CAP_KEYWORDS.some((kw) => lower.includes(kw.toLowerCase()))) {
    return 'usage_limit';
  }
  return 'rate_limit';
}
