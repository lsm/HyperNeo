import type { ProviderUsageResult } from '@hyperneo/shared/provider';
import type { NeoLine, NeoLineRanking, NeoLineScope } from '../../pack-contract.ts';

type LineFilter = { kinds?: string[]; repos?: string[]; projects?: string[] };
export type RouteLine = NeoLine & { stopAtPercent?: number };
export type Route = { kind: string; repos?: string[]; lines: RouteLine[] };
export type LineRule = { line: NeoLine; only?: LineFilter; never?: LineFilter };
export type LineHold = {
  provider: string;
  model: string;
  reason?: string;
  retryAt?: number;
  waiting?: boolean;
};
export type UsageReading = { result: ProviderUsageResult; readAt: number; note?: string };
export type Availability =
  | 'ready'
  | 'not configured'
  | 'not signed in'
  | 'availability unknown'
  | `driver ${string}`;

export const USAGE_STALE_MS = 15 * 60 * 1000;
const CROWDED_PERCENT = 70;
const RESET_SOON_MS = 30 * 60 * 1000;

export interface RankInput {
  kind: string;
  candidates: readonly NeoLine[];
  scope: NeoLineScope;
  prefs: { routes: readonly Route[]; rules: readonly LineRule[] };
  holds: readonly LineHold[];
  usage: Readonly<Record<string, UsageReading | undefined>>;
  availability: Readonly<Record<string, Availability | undefined>>;
  now: number;
  byRoom?: boolean;
}

export const usesProviderLogin = (line: NeoLine) =>
  !line.daemon && (line.harness === undefined || line.harness === 'hyperneo');

export const loginOf = (line: NeoLine) =>
  usesProviderLogin(line) ? line.provider : `${line.harness ?? 'hyperneo'}@${line.daemon ?? ''}`;

export const names = (route: NeoLine, line: NeoLine) =>
  route.provider === line.provider &&
  route.model === line.model &&
  (route.harness === undefined || route.harness === line.harness) &&
  (route.effort === undefined || route.effort === line.effort);

const hasRepo = (repos: readonly string[], repo: string | undefined) =>
  repo !== undefined && repos.some((entry) => entry.toLowerCase() === repo.toLowerCase());

const matches = (filter: LineFilter, kind: string, scope: NeoLineScope) =>
  (!filter.kinds || filter.kinds.includes(kind)) &&
  (!filter.repos || hasRepo(filter.repos, scope.repo)) &&
  (!filter.projects ||
    (scope.projectId !== undefined && filter.projects.includes(scope.projectId)));

function allowed(line: NeoLine, input: RankInput): boolean {
  const rules = input.prefs.rules.filter((rule) => names(rule.line, line));
  if (rules.some((rule) => rule.never && matches(rule.never, input.kind, input.scope)))
    return false;
  const only = rules.flatMap((rule) => (rule.only ? [rule.only] : []));
  return only.length === 0 || only.some((filter) => matches(filter, input.kind, input.scope));
}

const current = (window: { resetAt: string | null }, now: number) =>
  !window.resetAt || !(Date.parse(window.resetAt) <= now);

export function usageCurrent(reading: UsageReading | undefined, now: number): boolean {
  return (
    !!reading &&
    now - reading.readAt <= USAGE_STALE_MS &&
    (!reading.result.supported || reading.result.windows.every((window) => current(window, now)))
  );
}

function usedWindows(reading: UsageReading | undefined, now: number) {
  if (!reading?.result.supported || now - reading.readAt > USAGE_STALE_MS) return [];
  return reading.result.windows
    .filter((window) => window.limit > 0 && current(window, now))
    .map((window) => ({ ...window, percent: (window.used / window.limit) * 100 }));
}

const highest = (windows: readonly { percent: number }[]) =>
  Math.max(...windows.map((window) => window.percent));

function usedPercent(reading: UsageReading | undefined, now: number): number | null {
  const windows = usedWindows(reading, now);
  return windows.length ? highest(windows) : null;
}

function roomOf(reading: UsageReading | undefined, now: number) {
  const windows = usedWindows(reading, now);
  if (!windows.length)
    return {
      load: null,
      crowded: false,
      reason: reading?.note ? `usage unknown: ${reading.note}` : 'usage unknown',
    };
  const resetsSoon = (window: (typeof windows)[number]) =>
    window.label.endsWith('5 hours') &&
    !!window.resetAt &&
    Date.parse(window.resetAt) - now <= RESET_SOON_MS;
  const lasting = windows.filter((window) => !resetsSoon(window));
  const load = lasting.length ? highest(lasting) : 0;
  const crowded = load >= CROWDED_PERCENT;
  const figures = [
    ...['5 hours', '7 days']
      .filter((label) => !windows.some((window) => window.label.includes(label)))
      .map((label) => `${label} unknown`),
    ...windows.map(
      (window) =>
        `${window.label} ${Math.round(window.percent)}% used${
          resetsSoon(window) ? ` (resets ${window.resetAt})` : ''
        }`
    ),
  ].join(', ');
  return {
    load,
    crowded,
    reason: crowded ? `behind, ${CROWDED_PERCENT}% or more used: ${figures}` : figures,
  };
}

function skipReason(line: NeoLine, stopAt: number | undefined, input: RankInput): string | null {
  const availability = input.availability[loginOf(line)] ?? 'not configured';
  if (availability !== 'ready') return availability;
  if (!allowed(line, input)) return 'excluded by a rule';
  const hold = input.holds.find(
    (held) =>
      usesProviderLogin(line) &&
      held.provider === line.provider &&
      held.model === line.model &&
      (held.waiting || (held.retryAt ?? 0) > input.now)
  );
  if (hold)
    return `held${hold.reason ? ` (${hold.reason})` : ''} until ${
      hold.waiting || hold.retryAt === undefined
        ? 'the session is retried'
        : new Date(hold.retryAt).toISOString()
    }`;
  const percent = usedPercent(input.usage[loginOf(line)], input.now);
  if (percent !== null && percent >= 100) return 'usage exhausted';
  if (percent !== null && stopAt !== undefined && percent > stopAt)
    return `over stopAtPercent ${stopAt}`;
  return null;
}

export function routeFor(
  all: readonly Route[],
  kind: string,
  scope: NeoLineScope
): Route | undefined {
  const routes = all.filter((route) => route.kind === kind);
  return (
    routes.find((entry) => entry.repos && hasRepo(entry.repos, scope.repo)) ??
    routes.find((entry) => !entry.repos)
  );
}

export function rankLines(input: RankInput): NeoLineRanking {
  const route = routeFor(input.prefs.routes, input.kind, input.scope);
  const position = (line: NeoLine) => {
    const index = route?.lines.findIndex((entry) => names(entry, line)) ?? -1;
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  };
  const placed = input.candidates
    .map((line, index) => {
      const room = roomOf(input.usage[loginOf(line)], input.now);
      const byRoom = input.byRoom
        ? { crowded: Number(room.crowded), load: room.load ?? CROWDED_PERCENT }
        : { crowded: 0, load: 0 };
      return { line, index, position: position(line), room, ...byRoom };
    })
    .sort(
      (a, b) =>
        a.crowded - b.crowded ||
        (a.position === b.position ? 0 : a.position - b.position) ||
        a.load - b.load ||
        a.index - b.index
    );
  const ranked: NeoLineRanking['ranked'][number][] = [];
  const skipped: NeoLineRanking['skipped'][number][] = [];
  for (const { line, room } of placed) {
    const stopAt = route?.lines.find((entry) => names(entry, line))?.stopAtPercent;
    const reason = skipReason(line, stopAt, input);
    if (reason) skipped.push({ line, reason });
    else if (input.byRoom) ranked.push({ line, reason: room.reason });
    else ranked.push(room.load === null ? { line, reason: 'usage unknown' } : { line });
  }
  return { ranked, skipped, exhausted: input.candidates.length > 0 && ranked.length === 0 };
}
