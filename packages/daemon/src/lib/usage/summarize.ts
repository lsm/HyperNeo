import type { UsageCall, UsageCompaction, UsageSourceId } from './calls.ts';

/** A stored call with its source and attribution (null: the human's own). */
export type UsageRow = UsageCall & { source: UsageSourceId; attribution: string | null };
export type UsageCompactionRow = UsageCompaction & {
  source: UsageSourceId;
  attribution: string | null;
};

export type UsageBucket = 'hour' | 'day' | 'week' | 'month';
export type UsageGroupBy = 'source' | 'model' | 'attribution';

export interface UsageSummaryRow {
  /** ISO start of the bucket, in UTC. */
  bucket: string;
  group: string;
  calls: number;
  uncachedInput: number;
  cacheWrite: number | null;
  cacheRead: number | null;
  output: number;
  reasoning: number | null;
  /** Cache read share of input, over calls that report cache; null when none do. */
  cacheHitRate: number | null;
  /** Context size per call; null in a group that holds only compactions. */
  contextMedian: number | null;
  contextP90: number | null;
  compactions: number;
  /** Input weighted by price: cache write ×1.25, cache read ×0.1. */
  weightedInput: number;
}

const HUMAN = 'human';
const UNKNOWN_MODEL = 'unknown';

/** UTC start of the bucket holding `at`; weeks start on Monday. */
function bucketStart(at: string, bucket: UsageBucket): string {
  const d = new Date(at);
  if (bucket === 'month')
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  if (bucket === 'hour') return new Date(day + d.getUTCHours() * 3_600_000).toISOString();
  if (bucket === 'day') return new Date(day).toISOString();
  const sinceMonday = (d.getUTCDay() + 6) % 7;
  return new Date(day - sinceMonday * 86_400_000).toISOString();
}

/** Nearest-rank percentile of a sorted list; null when it is empty. */
const percentile = (sorted: number[], p: number): number | null =>
  sorted.length ? sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] : null;

/** Sum of the reported values; null when none is reported. */
function sumReported(values: (number | null)[]): number | null {
  const reported = values.filter((value): value is number => value !== null);
  return reported.length ? reported.reduce((sum, value) => sum + value, 0) : null;
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

function summarizeGroup(
  bucket: string,
  group: string,
  calls: UsageRow[],
  compactions: number
): UsageSummaryRow {
  const cacheWrite = sumReported(calls.map((call) => call.cacheWrite));
  const cacheRead = sumReported(calls.map((call) => call.cacheRead));
  const withCache = calls.filter((call) => call.cacheRead !== null);
  const cacheInput = sum(
    withCache.map((call) => call.uncachedInput + (call.cacheWrite ?? 0) + (call.cacheRead ?? 0))
  );
  const uncachedInput = sum(calls.map((call) => call.uncachedInput));
  const context = calls.map((call) => call.contextTokens).sort((a, b) => a - b);
  return {
    bucket,
    group,
    calls: calls.length,
    uncachedInput,
    cacheWrite,
    cacheRead,
    output: sum(calls.map((call) => call.output)),
    reasoning: sumReported(calls.map((call) => call.reasoning)),
    cacheHitRate: withCache.length && cacheInput ? (cacheRead ?? 0) / cacheInput : null,
    contextMedian: percentile(context, 0.5),
    contextP90: percentile(context, 0.9),
    compactions,
    weightedInput: uncachedInput + (cacheWrite ?? 0) * 1.25 + (cacheRead ?? 0) * 0.1,
  };
}

/**
 * Totals per bucket and group, sorted by bucket then group. Calls must already
 * be unique by `callKey`. A compaction has no model of its own, so under
 * `groupBy: 'model'` it counts toward the model of its session's latest call
 * at or before it.
 */
export function summarizeUsage(
  calls: UsageRow[],
  options: { bucket: UsageBucket; groupBy: UsageGroupBy; compactions?: UsageCompactionRow[] }
): UsageSummaryRow[] {
  const { bucket, groupBy } = options;
  const groupOf = (row: {
    source: UsageSourceId;
    attribution: string | null;
    model?: string | null;
  }) =>
    groupBy === 'source'
      ? row.source
      : groupBy === 'attribution'
        ? (row.attribution ?? HUMAN)
        : (row.model ?? UNKNOWN_MODEL);

  const byTime = [...calls].sort((a, b) => a.at.localeCompare(b.at));
  const modelAt = (compaction: UsageCompactionRow) =>
    byTime.findLast(
      (call) =>
        call.source === compaction.source &&
        call.sessionId === compaction.sessionId &&
        call.at <= compaction.at
    )?.model ?? null;

  const groups = new Map<
    string,
    { bucket: string; group: string; calls: UsageRow[]; compactions: number }
  >();
  const entry = (at: string, group: string) => {
    const start = bucketStart(at, bucket);
    const key = JSON.stringify([start, group]);
    let found = groups.get(key);
    if (!found) groups.set(key, (found = { bucket: start, group, calls: [], compactions: 0 }));
    return found;
  };
  for (const call of byTime) entry(call.at, groupOf(call)).calls.push(call);
  for (const compaction of options.compactions ?? []) {
    entry(compaction.at, groupOf({ ...compaction, model: modelAt(compaction) })).compactions += 1;
  }

  return [...groups.values()]
    .sort((a, b) => a.bucket.localeCompare(b.bucket) || a.group.localeCompare(b.group))
    .map((found) => summarizeGroup(found.bucket, found.group, found.calls, found.compactions));
}
