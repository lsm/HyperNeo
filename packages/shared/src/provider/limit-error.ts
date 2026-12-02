import type { SDKRateLimitInfo } from '../sdk/sdk.d.ts';
import { RATE_LIMIT_MESSAGE_PATTERN } from './error-taxonomy.js';

export const MAX_RESET_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;

export type ResetTimestampStrategy =
  | 'iso8601'
  | 'yyyymmdd-hms'
  | 'epoch-millis'
  | 'epoch-seconds'
  | 'relative-delay'
  | 'clock-zone'
  | 'structured';

export interface ParsedReset {
  resetAtMs: number;
  strategy: ResetTimestampStrategy;
}

const ISO_WITH_TZ_RE =
  /(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})/g;

const LOCAL_DATETIME_RE =
  /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?(?![Zz]|[+-]\d{2}|\.\d|\d)/g;

const EPOCH_MILLIS_RE = /\b\d{13}\b/g;

const EPOCH_SECONDS_RE = /\b\d{10}\b/g;

const RELATIVE_RESET_RE =
  /\b(?:reset|retry|try again|lifted|available)[^.]{0,60}?\b(?:in|after)\s+(\d{1,4})\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\b/gi;

const RELATIVE_UNIT_MS: Record<string, number> = {
  second: 1000,
  sec: 1000,
  minute: 60 * 1000,
  min: 60 * 1000,
  hour: 60 * 60 * 1000,
  hr: 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
};

const CLOCK_ZONE_RESET_RE =
  /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([A-Za-z_]+(?:\/[\w+-]+)+|UTC)\)/gi;

function zoneOffsetMs(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(ms);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'));
  return wall - Math.floor(ms / 60_000) * 60_000;
}

// Next instant after `now` when the clock in `timeZone` reads hour:minute.
function nextClockInZone(hour: number, minute: number, timeZone: string, now: number): number {
  const local = new Date(now + zoneOffsetMs(now, timeZone));
  for (const day of [0, 1]) {
    const wall = Date.UTC(
      local.getUTCFullYear(),
      local.getUTCMonth(),
      local.getUTCDate() + day,
      hour,
      minute
    );
    const ms = wall - zoneOffsetMs(wall - zoneOffsetMs(wall, timeZone), timeZone);
    if (ms > now) return ms;
  }
  return Number.NaN;
}

function parseClockZoneGroups(groups: RegExpMatchArray, now: number): number {
  const [, hh, mi, meridiem, zone] = groups;
  const hour = (Number(hh) % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0);
  try {
    return nextClockInZone(hour, Number(mi ?? 0), zone, now);
  } catch {
    return Number.NaN; // unknown time zone
  }
}

function relativeUnitMs(unit: string): number {
  const normalized = unit.toLowerCase().replace(/s$/, '');
  return RELATIVE_UNIT_MS[normalized] ?? 0;
}

function isValidReset(ms: number, now: number): boolean {
  if (!Number.isFinite(ms)) return false;
  return ms > now && ms <= now + MAX_RESET_HORIZON_MS;
}

function parseLocalGroups(groups: RegExpMatchArray): number {
  const [, yyyy, mm, dd, hh, mi, ss] = groups;
  return new Date(`${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}`).getTime();
}

function parseIsoWithTzGroups(groups: RegExpMatchArray): number {
  const [, yyyy, mm, dd, hh, mi, ss, tz] = groups;
  let offset = '';
  if (tz !== 'Z') {
    const raw = tz.replace(':', '');
    offset = `${raw.slice(0, 3)}:${raw.slice(3)}`;
  }
  const iso = `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}${tz === 'Z' ? 'Z' : offset}`;
  return new Date(iso).getTime();
}

export function extractResetTimestamp(
  errorMessage: string,
  now: number = Date.now()
): ParsedReset | null {
  if (!errorMessage) return null;

  const isoMatches = errorMessage.matchAll(ISO_WITH_TZ_RE);
  for (const m of isoMatches) {
    const ms = parseIsoWithTzGroups(m);
    if (isValidReset(ms, now)) return { resetAtMs: ms, strategy: 'iso8601' };
  }

  const localMatches = errorMessage.matchAll(LOCAL_DATETIME_RE);
  for (const m of localMatches) {
    const ms = parseLocalGroups(m);
    if (isValidReset(ms, now)) return { resetAtMs: ms, strategy: 'yyyymmdd-hms' };
  }

  for (const m of errorMessage.matchAll(EPOCH_MILLIS_RE)) {
    const ms = Number.parseInt(m[0], 10);
    if (isValidReset(ms, now)) return { resetAtMs: ms, strategy: 'epoch-millis' };
  }

  for (const m of errorMessage.matchAll(EPOCH_SECONDS_RE)) {
    const ms = Number.parseInt(m[0], 10) * 1000;
    if (isValidReset(ms, now)) return { resetAtMs: ms, strategy: 'epoch-seconds' };
  }

  for (const m of errorMessage.matchAll(RELATIVE_RESET_RE)) {
    const delayMs = Number.parseInt(m[1], 10) * relativeUnitMs(m[2]);
    const ms = now + delayMs;
    if (delayMs > 0 && isValidReset(ms, now)) {
      return { resetAtMs: ms, strategy: 'relative-delay' };
    }
  }

  for (const m of errorMessage.matchAll(CLOCK_ZONE_RESET_RE)) {
    const ms = parseClockZoneGroups(m, now);
    if (isValidReset(ms, now)) return { resetAtMs: ms, strategy: 'clock-zone' };
  }

  return null;
}

export const USAGE_CAP_KEYWORDS = [
  'usage',
  'cap',
  'quota',
  'daily',
  'weekly',
  '上限',
  '额度',
  '小时',
  '周',
];

const HTTP_402_STATUS_RE = /\b402\b/;

const BILLING_402_CONTEXT_RE = /payment|insufficient|quota|credit|balance/i;

export function isNonRetryableBillingError(
  errorMessage: string,
  now: number = Date.now()
): boolean {
  const lower = errorMessage.toLowerCase();
  const resettable = !!extractResetTimestamp(errorMessage, now);
  return (
    (HTTP_402_STATUS_RE.test(errorMessage) && BILLING_402_CONTEXT_RE.test(errorMessage)) ||
    (!resettable &&
      (lower.includes('no quota') ||
        lower.includes('quota exceeded') ||
        lower.includes('insufficient_quota')))
  );
}

export type LimitErrorKind = 'rate_limit' | 'usage_limit';

export type LimitErrorConfidence = 'structured' | 'deterministic';

export interface LimitErrorAssessment {
  readonly isLimit: boolean;
  readonly kind: LimitErrorKind | null;
  readonly resetAtMs: number | null;
  readonly confidence: LimitErrorConfidence | null;
  readonly source: string;
  readonly billingTerminal: boolean;
}

export interface LimitErrorSignal {
  readonly rawText?: string;
  readonly httpStatus?: number | null;
  readonly sdkErrorTag?: string;
  readonly terminalReason?: string;
  readonly rateLimitInfo?: SDKRateLimitInfo;
}

const GLM_LIMIT_CODE_BRACKETS = ['[1305]', '[1308]', '[1313]'];

const LIMIT_TEXT_MARKERS = [...GLM_LIMIT_CODE_BRACKETS, '使用上限', '限额将在', 'usage limit'];

const HIT_YOUR_LIMIT_RE = /\bhit your (?:\S+ ){0,2}limit\b/i;

const BILLING_CYCLE_RE = /billing cycle|purchase extra usage|upgrade your plan/i;

const PROMPT_TOO_LONG_RE = /prompt is too long/i;

const LIMIT_TERMINAL_REASONS = new Set(['blocking_limit', 'rapid_refill_breaker']);

export function normalizeEpochMs(value: number): number {
  return value > 0 && value < 1e12 ? value * 1000 : value;
}

function isRejectedRateLimitEvent(rateLimitInfo: SDKRateLimitInfo): boolean {
  return rateLimitInfo.status === 'rejected' || rateLimitInfo.overageStatus === 'rejected';
}

function isStructuredBillingTerminal(rateLimitInfo: SDKRateLimitInfo | undefined): boolean {
  if (!rateLimitInfo) return false;
  return (
    rateLimitInfo.errorCode === 'credits_required' ||
    rateLimitInfo.overageDisabledReason === 'out_of_credits'
  );
}

function structuredResetAtMs(rateLimitInfo: SDKRateLimitInfo, now: number): number | null {
  const candidates: Array<[boolean, number | undefined]> = [
    [rateLimitInfo.status === 'rejected', rateLimitInfo.resetsAt],
    [rateLimitInfo.overageStatus === 'rejected', rateLimitInfo.overageResetsAt],
  ];
  let earliest: number | null = null;
  for (const [rejected, candidate] of candidates) {
    if (!rejected) continue;
    if (typeof candidate !== 'number' || !Number.isFinite(candidate)) continue;
    const ms = normalizeEpochMs(candidate);
    if (ms > now && ms <= now + MAX_RESET_HORIZON_MS) {
      if (earliest === null || ms < earliest) earliest = ms;
    }
  }
  return earliest;
}

const FRAMED_429_RE =
  /\b(?:status|code|http|error|failed|failure|rejected|returned)\W{0,10}429\b(?!\s*(?:ms|millisecond|second|sec|minute|min|hour|hr|s)\b)|\(\s*429\s*\)|\b429\b[^A-Za-z0-9]{0,3}(?:too many requests|rate[ _-]?limit)/i;

function looksLikeLimitText(rawText: string): boolean {
  if (FRAMED_429_RE.test(rawText)) return true;
  if (RATE_LIMIT_MESSAGE_PATTERN.test(rawText)) return true;
  if (HIT_YOUR_LIMIT_RE.test(rawText)) return true;
  const lower = rawText.toLowerCase();
  return LIMIT_TEXT_MARKERS.some((marker) => lower.includes(marker.toLowerCase()));
}

function limitKindForRateLimitType(rateLimitType: string): LimitErrorKind {
  if (rateLimitType === 'five_hour') return 'usage_limit';
  if (rateLimitType === 'overage') return 'usage_limit';
  if (rateLimitType.startsWith('seven_day')) return 'usage_limit';
  return 'rate_limit';
}

function resolveLimitKind(
  rawText: string,
  resetAtMs: number | null,
  rateLimitType: string | undefined,
  billingTerminal: boolean
): LimitErrorKind {
  if (rateLimitType) return limitKindForRateLimitType(rateLimitType);
  if (billingTerminal) return 'usage_limit';
  if (resetAtMs !== null) return 'usage_limit';
  const lower = rawText.toLowerCase();
  return USAGE_CAP_KEYWORDS.some((kw) => lower.includes(kw.toLowerCase()))
    ? 'usage_limit'
    : 'rate_limit';
}

export function assessLimitError(
  signal: LimitErrorSignal,
  now: number = Date.now()
): LimitErrorAssessment {
  const rawText = signal.rawText ?? '';

  const structuredReset = signal.rateLimitInfo
    ? structuredResetAtMs(signal.rateLimitInfo, now)
    : null;
  const structuredRejected = signal.rateLimitInfo
    ? isRejectedRateLimitEvent(signal.rateLimitInfo)
    : false;
  const parsed = rawText !== '' ? extractResetTimestamp(rawText, now) : null;
  const resetAtMs = structuredReset ?? parsed?.resetAtMs ?? null;
  const tagBilling = signal.sdkErrorTag === 'billing_error';
  const billingTerminal =
    resetAtMs === null &&
    (signal.httpStatus === 402 ||
      tagBilling ||
      isStructuredBillingTerminal(signal.rateLimitInfo) ||
      (rawText !== '' && isBillingTerminal(rawText, now)));
  const textLimit = rawText !== '' && looksLikeLimitText(rawText);
  const statusLimit = signal.httpStatus === 429 || signal.httpStatus === 402;
  const tagLimit = signal.sdkErrorTag === 'rate_limit';
  const terminalLimit =
    signal.terminalReason !== undefined &&
    LIMIT_TERMINAL_REASONS.has(signal.terminalReason) &&
    !PROMPT_TOO_LONG_RE.test(rawText);

  const isLimit =
    structuredRejected ||
    structuredReset !== null ||
    textLimit ||
    statusLimit ||
    tagLimit ||
    tagBilling ||
    terminalLimit ||
    billingTerminal;
  if (!isLimit) {
    return {
      isLimit: false,
      kind: null,
      resetAtMs: null,
      confidence: null,
      source: 'none',
      billingTerminal: false,
    };
  }

  let source = 'text';
  if (structuredReset !== null || structuredRejected) source = 'rate_limit_event';
  else if (tagLimit) source = 'sdk-error-tag';
  else if (statusLimit) source = 'http-status';
  else if (parsed) source = `parsed:${parsed.strategy}`;
  else if (billingTerminal) source = 'billing';

  return {
    isLimit: true,
    kind: resolveLimitKind(
      rawText,
      resetAtMs,
      signal.rateLimitInfo?.rateLimitType,
      billingTerminal
    ),
    resetAtMs,
    confidence: structuredReset !== null || structuredRejected ? 'structured' : 'deterministic',
    source,
    billingTerminal,
  };
}

export function isBillingTerminal(rawText: string, now: number = Date.now()): boolean {
  if (extractResetTimestamp(rawText, now) !== null) return false;
  return isNonRetryableBillingError(rawText, now) || BILLING_CYCLE_RE.test(rawText);
}
