import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { normalizeSQLiteQuery } from '../packages/daemon/src/storage/sqlite-query-normalization.ts';

interface LagEvent {
  message: string;
  timestamp?: number;
  kind: 'blocked' | 'unresponsive';
  durationMs: number;
  sql: string;
}

interface Day {
  day: string;
  blocks: number;
  unresponsive: number;
  worstBlockMs: number;
}

interface Group {
  day: string;
  sql: string;
  blocks: number;
  totalMs: number;
  worstMs: number;
}

interface Window {
  since?: number;
  until?: number;
}

interface Report {
  days: Day[];
  groups: Group[];
  undated: { blocks: number; unresponsive: number };
}

function timestampOf(value: unknown): number | undefined {
  const timestamp = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(timestamp) && !Number.isNaN(new Date(timestamp).getTime())
    ? timestamp
    : undefined;
}

function parseEvents(text: string): LagEvent[] {
  const events: LagEvent[] = [];
  for (const line of text.split(/\r?\n/)) {
    let message = line;
    let timestamp: number | undefined;
    if (line.startsWith('{')) {
      try {
        const record = JSON.parse(line);
        if (typeof record?.message !== 'string') continue;
        message = record.message;
        timestamp = timestampOf(record.timestamp);
      } catch {
        continue;
      }
    } else {
      const prefix = line.match(/^\[?(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))\]?\s+/);
      if (prefix) {
        timestamp = timestampOf(prefix[1]);
        message = line.slice(prefix[0].length);
      }
    }
    const match = message.match(
      /^\[Daemon\] Event loop (blocked|unresponsive) for (\d+)ms(?:; slowest SQL \d+ms: (.+))?/
    );
    if (!match || Number(match[2]) < 1000) continue;
    events.push({
      message,
      timestamp,
      kind: match[1] as LagEvent['kind'],
      durationMs: Number(match[2]),
      sql: match[3]
        ? normalizeSQLiteQuery(match[3]).replace(/\(\s*\?\s*\.\s*\.\s*\)/g, '(?..)')
        : 'no SQL',
    });
  }
  return events;
}

export function readLagEvents(text: string, timestamps?: string): LagEvent[] {
  const events = parseEvents(text);
  if (timestamps === undefined) return events;
  const mirror = parseEvents(timestamps);
  const offset = events.length - mirror.length;
  if (offset < 0 || mirror.some((event, i) => event.message !== events[offset + i].message)) {
    throw new Error(
      'Timestamp log does not match the console lag-event suffix; use matching logs.'
    );
  }
  return events.map((event, i) =>
    i < offset ? event : { ...event, timestamp: mirror[i - offset].timestamp }
  );
}

export function summarizeLag(events: LagEvent[], window: Window = {}): Report {
  const days = new Map<string, Day>();
  const groups = new Map<string, Group>();
  const undated = { blocks: 0, unresponsive: 0 };
  for (const event of events) {
    if (
      event.timestamp === undefined &&
      (window.since !== undefined || window.until !== undefined)
    ) {
      undated[event.kind === 'blocked' ? 'blocks' : 'unresponsive']++;
      continue;
    }
    if (
      event.timestamp !== undefined &&
      (event.timestamp < (window.since ?? -Infinity) ||
        event.timestamp >= (window.until ?? Infinity))
    )
      continue;
    const day =
      event.timestamp === undefined
        ? 'undated'
        : new Date(event.timestamp).toISOString().slice(0, 10);
    const daily = days.get(day) ?? { day, blocks: 0, unresponsive: 0, worstBlockMs: 0 };
    days.set(day, daily);
    if (event.kind === 'unresponsive') {
      daily.unresponsive++;
      continue;
    }
    daily.blocks++;
    daily.worstBlockMs = Math.max(daily.worstBlockMs, event.durationMs);
    const key = `${day}\0${event.sql}`;
    const group = groups.get(key) ?? { day, sql: event.sql, blocks: 0, totalMs: 0, worstMs: 0 };
    group.blocks++;
    group.totalMs += event.durationMs;
    group.worstMs = Math.max(group.worstMs, event.durationMs);
    groups.set(key, group);
  }
  return {
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    groups: [...groups.values()].sort(
      (a, b) => a.day.localeCompare(b.day) || b.totalMs - a.totalMs || a.sql.localeCompare(b.sql)
    ),
    undated,
  };
}

export interface StallAttribution {
  source: 'block' | 'slow query';
  stalls: number;
  offCpu: number;
  cpuBound: number;
  worstMs: number;
  overloaded: number;
}

const OFF_CPU_SHARE = 0.8;

export function attributeStalls(text: string, window: Window = {}): StallAttribution[] {
  const rows = new Map<StallAttribution['source'], StallAttribution>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let record: {
      timestamp?: number;
      message?: string;
      metadata?: {
        lagMs?: number;
        durationMs?: number;
        cpuMs?: number;
        resources?: { threadCpuMs?: number };
      };
      machineLoad?: { runnable?: number; cpus?: number };
    };
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const at = timestampOf(record.timestamp);
    if (at === undefined || at < (window.since ?? -Infinity) || at >= (window.until ?? Infinity))
      continue;
    const meta = record.metadata ?? {};
    let source: StallAttribution['source'];
    let wallMs: number;
    let cpuMs: number;
    if (record.message === 'event_loop.lag_activity') {
      source = 'block';
      wallMs = Number(meta.lagMs);
      cpuMs = Number(meta.resources?.threadCpuMs);
    } else if (record.message === 'sqlite.query.slow') {
      source = 'slow query';
      wallMs = Number(meta.durationMs);
      cpuMs = Number(meta.cpuMs);
    } else continue;
    if (!Number.isFinite(wallMs) || !Number.isFinite(cpuMs) || wallMs <= 0) continue;
    const row = rows.get(source) ?? {
      source,
      stalls: 0,
      offCpu: 0,
      cpuBound: 0,
      worstMs: 0,
      overloaded: 0,
    };
    rows.set(source, row);
    row.stalls++;
    if (1 - cpuMs / wallMs >= OFF_CPU_SHARE) row.offCpu++;
    else row.cpuBound++;
    row.worstMs = Math.max(row.worstMs, Math.round(wallMs));
    const { runnable, cpus } = record.machineLoad ?? {};
    if (typeof runnable === 'number' && typeof cpus === 'number' && runnable > cpus)
      row.overloaded++;
  }
  return [...rows.values()].sort((a, b) => a.source.localeCompare(b.source));
}

export interface SlowReplies {
  total: number;
  unanswered: number;
  worstMs: number;
  methods: Map<string, number>;
}

export function countSlowReplies(text: string, window: Window = {}): SlowReplies {
  const byRequest = new Map<string, { method: string; elapsedMs: number; answered: boolean }>();
  let anonymous = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let record: {
      timestamp?: number;
      message?: string;
      metadata?: { requestId?: string; method?: string; elapsedMs?: number; answered?: boolean };
    };
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record.message !== 'request.slow_reply') continue;
    const at = timestampOf(record.timestamp);
    if (at === undefined || at < (window.since ?? -Infinity) || at >= (window.until ?? Infinity))
      continue;
    const meta = record.metadata ?? {};
    const key = meta.requestId ?? `anonymous-${anonymous++}`;
    const before = byRequest.get(key);
    byRequest.set(key, {
      method: meta.method ?? before?.method ?? 'unknown',
      elapsedMs: Math.max(before?.elapsedMs ?? 0, Math.round(Number(meta.elapsedMs) || 0)),
      answered: (before?.answered ?? false) || meta.answered !== false,
    });
  }
  const result: SlowReplies = { total: 0, unanswered: 0, worstMs: 0, methods: new Map() };
  for (const request of byRequest.values()) {
    result.total++;
    if (!request.answered) result.unanswered++;
    result.worstMs = Math.max(result.worstMs, request.elapsedMs);
    result.methods.set(request.method, (result.methods.get(request.method) ?? 0) + 1);
  }
  return result;
}

export function renderSlowReplies(replies: SlowReplies): string {
  const top = [...replies.methods]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([method, count]) => `${method} ${count}`)
    .join(', ');
  return `Slow replies (a request took 10 s or more, the default client timeout; callers with another deadline can differ): ${replies.total}, never answered ${replies.unanswered}, worst ${replies.worstMs} ms${top ? `; by method: ${top}` : ''}`;
}

export interface TopProcessSummary {
  name: string;
  samples: number;
  peakPercent: number;
}

export function summarizeTopProcesses(text: string, window: Window = {}): TopProcessSummary[] {
  const byName = new Map<string, TopProcessSummary>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let record: { timestamp?: number; topProcesses?: { name?: string; cpuPercent?: number }[] };
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(record.topProcesses)) continue;
    const at = timestampOf(record.timestamp);
    if (at === undefined || at < (window.since ?? -Infinity) || at >= (window.until ?? Infinity))
      continue;
    const peaks = new Map<string, number>();
    for (const entry of record.topProcesses) {
      if (typeof entry.name !== 'string' || typeof entry.cpuPercent !== 'number') continue;
      peaks.set(entry.name, Math.max(peaks.get(entry.name) ?? 0, entry.cpuPercent));
    }
    for (const [name, peak] of peaks) {
      const row = byName.get(name) ?? { name, samples: 0, peakPercent: 0 };
      row.samples++;
      row.peakPercent = Math.max(row.peakPercent, peak);
      byName.set(name, row);
    }
  }
  return [...byName.values()].sort(
    (a, b) => b.samples - a.samples || b.peakPercent - a.peakPercent || a.name.localeCompare(b.name)
  );
}

export function renderTopProcesses(rows: TopProcessSummary[]): string {
  return rows.length === 0
    ? 'Top processes while load exceeded the CPU count: no samples.'
    : [
        'Top processes while load exceeded the CPU count (samples, peak CPU %):',
        ...rows.slice(0, 10).map((r) => `  ${r.name}: ${r.samples}, ${r.peakPercent}`),
      ].join('\n');
}

export function renderLagReport(report: Report, attribution: StallAttribution[] = []): string {
  return [
    '| Day (UTC) | Blocks | Unresponsive | Worst block (ms) |',
    '| --- | ---: | ---: | ---: |',
    ...report.days.map((d) => `| ${d.day} | ${d.blocks} | ${d.unresponsive} | ${d.worstBlockMs} |`),
    ...(report.days.length ? [] : ['No dated events in the selected window.']),
    '',
    '| Day (UTC) | Blocks | Total blocked (ms) | Worst block (ms) | Slowest SQL |',
    '| --- | ---: | ---: | ---: | --- |',
    ...report.groups.map(
      (g) =>
        `| ${g.day} | ${g.blocks} | ${g.totalMs} | ${g.worstMs} | ${g.sql.replaceAll('|', '\\|')} |`
    ),
    '',
    '| Stall | Count | Off-CPU (>=80% waiting) | CPU-bound | Worst (ms) | Load above CPUs |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...attribution.map(
      (a) =>
        `| ${a.source} | ${a.stalls} | ${a.offCpu} | ${a.cpuBound} | ${a.worstMs} | ${a.overloaded} |`
    ),
    '',
    `Undated events excluded: ${report.undated.blocks} blocks, ${report.undated.unresponsive} unresponsive.`,
    'SQL groups rank total blocked time, not SQL execution time. Watchdog stalls are counted separately.',
  ].join('\n');
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        timestamps: { type: 'string' },
        since: { type: 'string' },
        until: { type: 'string' },
      },
    });
    if (positionals.length === 0 || (positionals.length > 1 && values.timestamps !== undefined)) {
      throw new Error(
        'Usage: bun scripts/daemon-lag-tally.ts <log> [--timestamps <jsonl>] [--since <ISO>] [--until <ISO>]\n' +
          '       bun scripts/daemon-lag-tally.ts <lag-archive>/*.jsonl [--since <ISO>] [--until <ISO>]'
      );
    }
    const window: Window = {};
    for (const key of ['since', 'until'] as const) {
      if (values[key] === undefined) continue;
      const value = values[key];
      if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value) || timestampOf(value) === undefined) {
        throw new Error(`--${key} must be an ISO timestamp with timezone`);
      }
      window[key] = timestampOf(value);
    }
    if ((window.since ?? -Infinity) >= (window.until ?? Infinity)) {
      throw new Error('--since must precede --until');
    }
    const text = positionals.map((path) => readFileSync(path, 'utf8')).join('\n');
    const events = readLagEvents(
      text,
      values.timestamps === undefined ? undefined : readFileSync(values.timestamps, 'utf8')
    );
    console.log(
      `Window (UTC): ${values.since ?? 'unbounded'} <= timestamp < ${values.until ?? 'unbounded'}`
    );
    console.log(renderLagReport(summarizeLag(events, window), attributeStalls(text, window)));
    console.log(renderSlowReplies(countSlowReplies(text, window)));
    console.log(renderTopProcesses(summarizeTopProcesses(text, window)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
