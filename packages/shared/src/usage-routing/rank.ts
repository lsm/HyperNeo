import { fitThinking, parseThinking, THINKING, thinkingRank, type Thinking } from '../thinking.ts';
import type { ProviderUsageResult } from '../provider/index.ts';

export const THIS_MACHINE = 'local';
export type NeoLine = {
  provider: string;
  model: string;
  harness?: string;
  effort?: string;
  daemon?: string;
};
export type NeoLineScope = { repo?: string; projectId?: string; checked?: boolean };
type RankedLine = NeoLine & { routedAs?: NeoLine; unsized?: boolean };
export type NeoLineRanking = {
  ranked: readonly { line: RankedLine; reason?: string }[];
  skipped: readonly { line: RankedLine; reason: string }[];
  exhausted: boolean;
};

type LineFilter = { kinds?: string[]; repos?: string[]; projects?: string[] };
export type RouteLine = NeoLine & { stopAtPercent?: number };
export type Route = { kind: string; repos?: string[]; lines: RouteLine[] };
export type LineRule = {
  line: NeoLine;
  only?: LineFilter;
  never?: LineFilter;
  allow?: boolean;
  minEffort?: Thinking;
  maxEffort?: Thinking;
};
export type LineHold = {
  provider: string;
  model: string;
  reason?: string;
  retryAt?: number;
  waiting?: boolean;
};
export type UsageReading = { result: ProviderUsageResult; readAt: number; note?: string };
export type Availability =
  'ready' | 'not configured' | 'not signed in' | 'availability unknown' | `driver ${string}`;

export const USAGE_STALE_MS = 15 * 60 * 1000;
const FIVE_HOUR_FULL_PERCENT = 90;
const WEEKLY_FULL_PERCENT = 95;
const RESET_SOON_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const ORDINARY_PACE = 1;
const PACE_TOLERANCE = 0.1;
const PACE_POSITIONS_PER_UNIT = 10;
const FIVE_HOUR_MS = 5 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

export interface RankInput {
  kind: string;
  candidates: readonly (RankedLine & { position?: number; catalogId?: string })[];
  scope: NeoLineScope;
  prefs: { routes: readonly Route[]; rules: readonly LineRule[] };
  catalogPrefs?: RankInput['prefs'];
  holds: readonly LineHold[];
  usage: Readonly<Record<string, UsageReading | undefined>>;
  availability: Readonly<Record<string, Availability | undefined>>;
  now: number;
  byRoom?: boolean;
}

export const usesProviderLogin = (line: NeoLine) =>
  !line.daemon && (line.harness === undefined || line.harness === 'hyperneo');

export const loginOf = (line: NeoLine) =>
  usesProviderLogin(line)
    ? line.provider
    : !line.harness || line.harness === 'hyperneo'
      ? `hyperneo@${line.daemon}/${line.provider}`
      : `${line.harness}@${line.daemon ?? ''}`;

export const names = (route: NeoLine, line: NeoLine) =>
  route.provider === line.provider &&
  route.model === line.model &&
  (route.harness === undefined || route.harness === line.harness) &&
  (route.effort === undefined || route.effort === line.effort) &&
  (route.daemon === undefined || route.daemon === (line.daemon ?? THIS_MACHINE));

const hasRepo = (repos: readonly string[], repo: string | undefined) =>
  repo !== undefined && repos.some((entry) => entry.toLowerCase() === repo.toLowerCase());

const matches = (filter: LineFilter, kind: string, scope: NeoLineScope) =>
  (!filter.kinds || filter.kinds.includes(kind)) &&
  (!filter.repos || hasRepo(filter.repos, scope.repo)) &&
  (!filter.projects ||
    (scope.projectId !== undefined && filter.projects.includes(scope.projectId)));

export function boundedEffort(
  line: NeoLine,
  rules: readonly LineRule[],
  levels?: readonly string[]
) {
  const bounds = rules.filter(
    (rule) => (rule.minEffort || rule.maxEffort) && names(rule.line, line)
  );
  if (!bounds.length) return line.effort;
  const requested = parseThinking(line.effort);
  if (!requested) return;
  const supported = THINKING.filter(
    (level, index) =>
      (!levels?.length || levels.includes(level)) &&
      bounds.every(
        (rule) =>
          (!rule.minEffort || index >= thinkingRank(rule.minEffort)) &&
          (!rule.maxEffort || index <= thinkingRank(rule.maxEffort))
      )
  );
  return fitThinking(requested, supported, 'up');
}

export function modelAllowed(line: NeoLine, rules: readonly LineRule[]) {
  const provider = rules.filter(
    (rule) => rule.line.provider === line.provider && rule.allow !== undefined
  );
  return (
    !provider.some((rule) => !rule.allow && names(rule.line, line)) &&
    (!provider.some((rule) => rule.allow) ||
      provider.some((rule) => rule.allow && names(rule.line, line)))
  );
}

function allowed(line: NeoLine, input: RankInput): boolean {
  if (!modelAllowed(line, input.prefs.rules)) return false;
  const rules = input.prefs.rules.filter((rule) => names(rule.line, line));
  if (
    rules.some((rule) => rule.minEffort || rule.maxEffort) &&
    (!line.effort || boundedEffort(line, rules) !== line.effort)
  )
    return false;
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

type UsedWindow = ReturnType<typeof usedWindows>[number];

function usedPercent(reading: UsageReading | undefined, now: number): number | null {
  const windows = usedWindows(reading, now);
  return windows.length ? Math.max(...windows.map((window) => window.percent)) : null;
}

const isFiveHour = (window: UsedWindow) => /(^|\D)5[ -]?h(ours?)?\b/i.test(window.label);
const isWeekly = (window: UsedWindow) => /\bweek|(^|\D)(7[ -]?d(ays?)?|168h)\b/i.test(window.label);

function daysLeft(window: UsedWindow, now: number): number | null {
  const days = (Date.parse(window.resetAt ?? '') - now) / DAY_MS;
  return days > 0 ? days : null;
}

const percentPerDay = (window: UsedWindow, now: number) =>
  (100 - window.percent) / (daysLeft(window, now) ?? 7);

function pace(window: UsedWindow, now: number): number {
  if (isWeekly(window)) return percentPerDay(window, now) / (100 / 7);
  const hours = (Date.parse(window.resetAt ?? '') - now) / HOUR_MS;
  return (100 - window.percent) / (hours > 0 ? Math.max(hours, 0.5) : 5) / (100 / 5);
}

function paceAhead(window: UsedWindow, now: number): number {
  const length = isWeekly(window) ? WEEK_MS : isFiveHour(window) ? FIVE_HOUR_MS : null;
  if (length === null || !window.resetAt) return 0;
  const left = Date.parse(window.resetAt) - now;
  if (!(left > 0) || left > length) return 0;
  return Math.max(0, window.percent / 100 - (1 - left / length));
}

const paceFor = (windows: readonly UsedWindow[], now: number) => {
  const ahead = Math.max(0, ...windows.map((window) => paceAhead(window, now)));
  return {
    ahead,
    penalty: Math.max(0, ahead - PACE_TOLERANCE) * PACE_POSITIONS_PER_UNIT,
  };
};

function roomOf(reading: UsageReading | undefined, now: number) {
  const windows = usedWindows(reading, now);
  if (!windows.length)
    return {
      known: false,
      score: null,
      behind: null,
      ahead: 0,
      penalty: 0,
      figures: reading?.note ? `usage unknown: ${reading.note}` : 'usage unknown',
    };
  const resetsSoon = (window: UsedWindow) =>
    isFiveHour(window) && !!window.resetAt && Date.parse(window.resetAt) - now <= RESET_SOON_MS;
  const weekly = windows.filter(isWeekly);
  const behind = weekly.some((window) => window.percent >= WEEKLY_FULL_PERCENT)
    ? `weekly window at ${WEEKLY_FULL_PERCENT}% or more`
    : windows.some(
          (window) =>
            isFiveHour(window) && window.percent >= FIVE_HOUR_FULL_PERCENT && !resetsSoon(window)
        )
      ? `5-hour window at ${FIVE_HOUR_FULL_PERCENT}% or more`
      : null;
  const reset = (window: UsedWindow) => {
    if (resetsSoon(window)) return ` (resets ${window.resetAt})`;
    if (!isWeekly(window)) return '';
    const days = daysLeft(window, now);
    return days === null
      ? ' (reset unknown)'
      : ` (${Math.round(percentPerDay(window, now))}% a day for ${days.toFixed(1)} days)`;
  };
  const figures = [
    ...(windows.some(isFiveHour) ? [] : ['5 hours unknown']),
    ...(weekly.length ? [] : ['7 days unknown']),
    ...windows.map(
      (window) => `${window.label} ${Math.round(window.percent)}% used${reset(window)}`
    ),
  ].join(', ');
  const paced = windows.filter((window) => isWeekly(window) || isFiveHour(window));
  const score = paced.length ? Math.min(...paced.map((window) => pace(window, now))) : null;
  return { known: true, score, behind, figures, ...paceFor(windows, now) };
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

type Place = { position: number; rank: number; room: ReturnType<typeof roomOf> };

function roomReason({ room, rank, position }: Place, next: Place | undefined): string {
  if (room.behind) return `behind, ${room.behind}: ${room.figures}`;
  const pacing = `ahead of pace, ${Math.round(room.ahead * 100)}% over: ${room.figures}`;
  const slowed = room.penalty > 0 && Number.isFinite(position);
  if (!next) return slowed ? pacing : room.figures;
  if (next.room.behind) return `leads, the only line not behind: ${room.figures}`;
  if (rank < next.rank) return `leads by the saved route order: ${room.figures}`;
  return room.score === null ? room.figures : `leads, most room until reset: ${room.figures}`;
}

export function rankLines(input: RankInput): NeoLineRanking {
  const route = routeFor(input.prefs.routes, input.kind, input.scope);
  const position = (line: NeoLine, saved?: number) => {
    const index = saved ?? route?.lines.findIndex((entry) => names(entry, line)) ?? -1;
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  };
  const placed = input.candidates.map(({ position: saved, catalogId, ...line }, index) => {
    const at = position(line, saved);
    const skip = skipReason(
      catalogId ? { ...line, model: catalogId } : line,
      route?.lines[at]?.stopAtPercent,
      catalogId && input.catalogPrefs ? { ...input, prefs: input.catalogPrefs } : input
    );
    const room = roomOf(input.usage[loginOf(line)], input.now);
    const rank = input.byRoom ? at + room.penalty : at;
    return { line, index, position: at, rank, skip, room };
  });
  const score = ({ position, room }: Place) => {
    const known = placed.flatMap((peer) =>
      peer.position === position && !peer.skip && !peer.room.behind ? (peer.room.score ?? []) : []
    );
    return room.score ?? Math.min(ORDINARY_PACE, ...(known.length ? [Math.max(...known)] : []));
  };
  placed.sort(
    (a, b) =>
      (input.byRoom ? Number(!!a.room.behind) - Number(!!b.room.behind) : 0) ||
      (a.rank === b.rank ? 0 : a.rank - b.rank) ||
      (input.byRoom
        ? score(b) - score(a) || Number(a.room.score === null) - Number(b.room.score === null)
        : 0) ||
      a.index - b.index
  );
  const usable = placed.filter((place) => !place.skip);
  const ranked = usable.map((place, at) => {
    const { line, room } = place;
    if (input.byRoom) return { line, reason: roomReason(place, at === 0 ? usable[1] : undefined) };
    return room.known ? { line } : { line, reason: 'usage unknown' };
  });
  const skipped = placed.flatMap(({ line, skip }) => (skip ? [{ line, reason: skip }] : []));
  return { ranked, skipped, exhausted: input.candidates.length > 0 && ranked.length === 0 };
}
