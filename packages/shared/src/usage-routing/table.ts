import type { UsageReading } from './rank.ts';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const FIVE_HOUR_DAYS = 5 / 24;
const WEEK_DAYS = 7;
const MIN_ELAPSED_SHARE = 0.05;
export const USAGE_STALE_MS = 15 * 60 * 1000;

export type UsageWindow = {
  label: string;
  used: number;
  limit: number;
  resetAt: string | null;
};
export type UsedWindow = UsageWindow & { percent: number };

export const isFiveHour = (window: { label: string }) =>
  /(^|\D)5[ -]?h(ours?)?\b/i.test(window.label);
export const isWeekly = (window: { label: string }) =>
  /\bweek|(^|\D)(7[ -]?d(ays?)?|168h)\b/i.test(window.label);

export const windowCurrent = (window: { resetAt: string | null }, now: number) =>
  !window.resetAt || !(Date.parse(window.resetAt) <= now);

export function usedWindows(reading: UsageReading | undefined, now: number): UsedWindow[] {
  if (!reading?.result.supported || now - reading.readAt > USAGE_STALE_MS) return [];
  return reading.result.windows
    .filter((window) => window.limit > 0 && windowCurrent(window, now))
    .map((window) => ({ ...window, percent: (window.used / window.limit) * 100 }));
}

export type UsageTableWindow = {
  label: string;
  percentUsed: number;
  daysToReset: number | null;
  percentPerDay: number | null;
  projectedPercentAtReset: number | null;
  daysToExhaustion: number | null;
  runsOutBeforeReset: boolean | null;
};
export type UsageTableRow = {
  login: string;
  known: boolean;
  windows: UsageTableWindow[];
  runsOutBeforeReset: boolean | null;
  projectedPercentAtReset: number | null;
};

const round = (value: number, places = 1) => Math.round(value * 10 ** places) / 10 ** places;

export function pacedWindow(window: UsedWindow, now: number): UsageTableWindow {
  const length = isWeekly(window) ? WEEK_DAYS : isFiveHour(window) ? FIVE_HOUR_DAYS : null;
  const left = window.resetAt ? (Date.parse(window.resetAt) - now) / DAY_MS : NaN;
  const base = {
    label: window.label,
    percentUsed: round(window.percent),
    daysToReset: left > 0 ? round(left, 2) : null,
  };
  if (length === null || !(left > 0) || left > length)
    return {
      ...base,
      percentPerDay: null,
      projectedPercentAtReset: null,
      daysToExhaustion: null,
      runsOutBeforeReset: null,
    };
  const elapsed = Math.max(length - left, length * MIN_ELAPSED_SHARE);
  const perDay = window.percent / elapsed;
  const toExhaustion = perDay > 0 ? (100 - window.percent) / perDay : null;
  return {
    ...base,
    percentPerDay: round(perDay),
    projectedPercentAtReset: round(window.percent + perDay * left),
    daysToExhaustion: toExhaustion === null ? null : round(toExhaustion, 2),
    runsOutBeforeReset: toExhaustion !== null && toExhaustion < left,
  };
}

export function usageTableRow(
  login: string,
  reading: UsageReading | undefined,
  now: number
): UsageTableRow {
  const windows = usedWindows(reading, now).map((window) => pacedWindow(window, now));
  const projected = windows.flatMap((window) => window.projectedPercentAtReset ?? []);
  const judged = windows.flatMap((window) => window.runsOutBeforeReset ?? []);
  return {
    login,
    known: windows.length > 0,
    windows,
    runsOutBeforeReset: judged.length ? judged.some(Boolean) : null,
    projectedPercentAtReset: projected.length ? Math.max(...projected) : null,
  };
}

export function usageTable(
  logins: readonly string[],
  usage: Readonly<Record<string, UsageReading | undefined>>,
  now: number
): UsageTableRow[] {
  return [...new Set(logins)].map((login) => usageTableRow(login, usage[login], now));
}

export const paceOverrun = (row: UsageTableRow) =>
  Math.max(0, (row.projectedPercentAtReset ?? 0) / 100 - 1);
